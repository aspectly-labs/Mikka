import 'server-only'
import type { Pool } from 'pg'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { isCloudEdition } from '@/lib/edition'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'
import { recordE2BComputeSandbox, settleE2BAwakeInterval } from './e2b-compute-billing'
import { bindE2BResource, e2bCreateAccount } from '@/lib/secrets/e2b-resource'
import { E2BKeyError } from '@/lib/secrets/flag'
import { teardownKill } from './workspace-teardown'
import { killSandboxWithRetry } from './sandbox-kill-custody'
import { agentRuns } from '../db/schema'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

/** The `application` metadata of every sandbox Mikka creates (thread-machines, computer/e2b-provider, environment builds). */
const MIKKA_APPLICATIONS = new Set(['mikka', 'mikka-thread', 'mikka-environment-build'])
/** A new sandbox is recorded only after its create returns: younger ones are not judged yet. */
const GRACE_MS = 30 * 60_000
/** A kill retried this often (about a day and a half, with its growing wait) is reported as stuck. */
export const STUCK_KILL_ATTEMPTS = 12
const PAGE_LIMIT = 20
const AUTOMATIC_THREAD_CLEANUP_LIMIT = 50
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ListedSandbox { sandboxID: string; state: string; startedAt: string; metadata?: Record<string, string> }
export type ListSandboxes = (apiKey: string, nextToken?: string) => Promise<{ items: ListedSandbox[]; next: string | null }>

/** One page of GET /v2/sandboxes (docs.e2b.dev/api-reference/sandboxes/list-sandboxes-v2): running and paused, 100 a page. */
const listPage: ListSandboxes = async (apiKey, nextToken) => {
  const url = new URL('https://api.e2b.app/v2/sandboxes')
  url.searchParams.set('state', 'running,paused')
  url.searchParams.set('limit', '100')
  if (nextToken) url.searchParams.set('nextToken', nextToken)
  const response = await fetch(url, { headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(15_000), cache: 'no-store' })
  if (!response.ok) throw new CodedError('e2b_sandbox_list_failed', { detail: `http_${response.status}` })
  return { items: await response.json() as ListedSandbox[], next: response.headers.get('x-next-token') || null }
}

type ThreadOperationOwnership = {
  ownerId: string
  scope: string
  runWorkspaceId: string
  currentOperationId: string | null
  currentSandboxId: string | null
  currentState: string | null
}

/** A listed thread sandbox whose operation no longer owns a live machine row can
 * never become legitimate later: operation IDs are create idempotency keys, not
 * reusable custody tokens. Verify the operation/run/workspace tuple against the
 * durable account receipt before binding and killing it. A still-current empty
 * row is left to lifecycle recovery, which can adopt that exact operation. */
async function retireSupersededThreadOrphans(database: Pick<Pool, 'query'>, items: ListedSandbox[]) {
  const retired: string[] = []
  for (const item of items.slice(0, AUTOMATIC_THREAD_CLEANUP_LIMIT)) {
    const operationId = item.metadata?.operationId ?? ''
    const runId = item.metadata?.runId ?? ''
    const workspaceId = item.metadata?.workspaceId ?? ''
    if (!UUID_PATTERN.test(operationId) || !UUID_PATTERN.test(runId) || !UUID_PATTERN.test(workspaceId)) continue
    const startedAt = Date.parse(item.startedAt)
    try {
      const ownershipQuery = new PgDialect().sqlToQuery(sql`SELECT a."ownerId",a.scope,r."workspaceId" AS "runWorkspaceId",
          m."operationId" AS "currentOperationId",m."sandboxId" AS "currentSandboxId",m.state AS "currentState"
        FROM e2b_resource_accounts a JOIN ${agentRuns} r ON r.id=${runId} AND r."userId"=a."ownerId"
        LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=a."ownerId" AND m."workspaceId"=r."workspaceId"
        WHERE a.kind='operation' AND a.id=${operationId}`)
      const ownership = (await database.query<ThreadOperationOwnership>(ownershipQuery.sql, ownershipQuery.params)).rows[0]
      if (!ownership || ownership.runWorkspaceId !== workspaceId) continue
      const sameOperation = ownership.currentOperationId === operationId && ownership.currentState !== 'ended'
      if (sameOperation && (ownership.currentSandboxId == null || ownership.currentSandboxId === item.sandboxID)) continue
      const account = await e2bCreateAccount(ownership.ownerId, operationId, ownership.scope, database)
      await bindE2BResource(ownership.ownerId, 'sandbox', item.sandboxID, account.scope, database)
      try {
        await recordE2BComputeSandbox(ownership.ownerId, operationId, item.sandboxID, Number.isFinite(startedAt) ? new Date(startedAt) : undefined, undefined, database)
      } catch (error) {
        if (!(error instanceof E2BKeyError && error.code === 'e2b_unavailable')) throw error
      }
      await killSandboxWithRetry(database, ownership.ownerId, item.sandboxID, teardownKill)
      // Ownership was rejected before the delete attempt. Any provider time after
      // this point is cleanup latency, not compute the requesting thread used.
      await settleE2BAwakeInterval(ownership.ownerId, item.sandboxID).catch(() => undefined)
      retired.push(item.sandboxID)
    } catch (error) {
      logCodedError(new CodedError('orphan_thread_sandbox_cleanup_failed', { cause: error }), { sandboxId: item.sandboxID, operationId })
    }
  }
  return retired
}

/**
 * Finds the sandboxes the instance E2B account still
 * runs or keeps paused that no machine row and no pending kill knows: their data
 * is gone, they are not. A thread sandbox whose create operation was rotated or
 * retired is verifiably unowned, so it enters the existing kill-retry custody and
 * is killed here; other unknowns remain report-only because inventory alone does
 * not prove their owner or account. Also the kills that keep failing. Both go to
 * monitoring as one coded error with their ids, so a leftover machine is seen
 * within one sweep instead of found on the bill. Sandboxes on a person's own E2B
 * key cannot be listed here; their kills report through sandbox_kill_failed and
 * the stuck list. Runs on Cloud with an instance key only; elsewhere it returns null.
 */
export async function reportOrphanSandboxes(database: Pick<Pool, 'query'>, options: { env?: EnvMap; list?: ListSandboxes; now?: number } = {}) {
  const env = options.env ?? runtimeEnv()
  const apiKey = env.E2B_API_KEY?.trim()
  if (!isCloudEdition(env) || !apiKey) return null
  const list = options.list ?? listPage, now = options.now ?? Date.now()
  const listed: ListedSandbox[] = []
  let next: string | null = null
  for (let page = 0; page < PAGE_LIMIT; page++) {
    const result: { items: ListedSandbox[]; next: string | null } = await list(apiKey, next ?? undefined)
    listed.push(...result.items)
    next = result.next
    if (!next) break
  }
  const mikka = listed.filter(item => MIKKA_APPLICATIONS.has(item.metadata?.application ?? ''))
  const candidates = mikka.filter(item => now - Date.parse(item.startedAt) > GRACE_MS).map(item => item.sandboxID)
  const inventoryIds = mikka.map(item => item.sandboxID)
  const known = new Set(inventoryIds.length ? (await database.query<{ sandboxId: string }>(`
    SELECT "sandboxId" FROM thread_machines WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM cloud_machines WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM thread_machine_sessions WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM coding_review_sessions WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM environment_snapshots WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM sandbox_kill_retries WHERE "sandboxId"=ANY($1::text[])`, [inventoryIds])).rows.map(row => row.sandboxId) : [])
  const orphans = candidates.filter(id => !known.has(id)).sort()
  const retired = await retireSupersededThreadOrphans(database,
    mikka.filter(item => item.metadata?.application === 'mikka-thread' && !known.has(item.sandboxID)))
  const stuck = (await database.query<{ sandboxId: string }>(
    'SELECT "sandboxId" FROM sandbox_kill_retries WHERE attempts>=$1 ORDER BY "createdAt","sandboxId" LIMIT 50', [STUCK_KILL_ATTEMPTS])).rows.map(row => row.sandboxId)
  if (orphans.length || retired.length || stuck.length) logCodedError(new CodedError('orphan_sandboxes_found'), {
    orphans: orphans.length, retired: retired.length, stuck: stuck.length, orphanIds: orphans.slice(0, 50).join(','), retiredIds: retired.join(','), stuckIds: stuck.join(','), listTruncated: Boolean(next),
  })
  return { listed: listed.length, orphans, retired, stuck }
}
