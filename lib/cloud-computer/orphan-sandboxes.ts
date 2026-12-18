import 'server-only'
import type { Pool } from 'pg'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { isCloudEdition } from '@/lib/edition'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'
import { recordE2BComputeSandbox } from './e2b-compute-billing'
import { bindE2BResource, e2bCreateAccount } from '@/lib/secrets/e2b-resource'
import { E2BKeyError } from '@/lib/secrets/flag'
import { teardownKill } from './workspace-teardown'
import { killSandboxWithRetry } from './sandbox-kill-custody'
import { E2B } from 'e2b'
import { agentRuns } from '../db/schema'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

/** The `application` metadata of every sandbox Mikka creates (thread-machines, computer/e2b-provider, environment builds). */
const MIKKA_APPLICATIONS = new Set(['mikka', 'mikka-thread', 'mikka-environment-build'])
/** A new sandbox is recorded only after its create returns: younger ones are not judged yet. */
const GRACE_MS = 30 * 60_000
/** A kill retried this often (about a day and a half, with its growing wait) is reported as stuck. */
export const STUCK_KILL_ATTEMPTS = 12
const AUTOMATIC_THREAD_CLEANUP_LIMIT = 50
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ListedSandbox { sandboxID: string; state: string; startedAt: string; metadata?: Record<string, string> }
export type ListSandboxes = (apiKey: string, nextToken?: string) => Promise<{ items: ListedSandbox[]; next: string | null }>

/** One page through the pinned E2B SDK: running and paused, 100 a page.
 * The SDK owns control-plane serialization, retry classification and the API URL. */
const listPage = async (apiKey: string, nextToken: string | undefined, env: EnvMap): Promise<{ items: ListedSandbox[]; next: string | null }> => {
  try {
    const client = new E2B({
      apiKey,
      apiUrl: env.E2B_API_URL,
      sandboxUrl: env.E2B_SANDBOX_URL,
      proxy: env.HTTPS_PROXY ?? env.https_proxy,
      requestTimeoutMs: 15_000,
      retries: 0,
      httpVersion: env.E2B_HTTP_VERSION as '1.1' | '2' | undefined,
    })
    const pages = client.Sandbox.list({
      limit: 100,
      nextToken,
      order: 'asc',
      query: { state: ['running', 'paused'] },
    })
    const items = await pages.nextItems()
    if (pages.hasNext && !pages.nextToken) throw new Error('missing_next_cursor')
    return {
      items: items.map(item => ({
        sandboxID: item.sandboxId,
        state: item.state,
        startedAt: item.startedAt.toISOString(),
        metadata: item.metadata,
      })),
      next: pages.nextToken ?? null,
    }
  } catch (error) {
    throw new CodedError('e2b_sandbox_list_failed', { cause: error })
  }
}

type ThreadOperationCandidate = {
  item: ListedSandbox
  operationId: string
  runId: string
  workspaceId: string
  startedAt: number
}

type ThreadOperationOwnership = {
  sandboxId: string
  ownerId: string | null
  scope: string | null
  existingRunId: string | null
  runWorkspaceId: string | null
  machineWorkspaceId: string | null
  currentOperationId: string | null
  currentSandboxId: string | null
  currentState: string | null
}

function threadOperationCandidate(item: ListedSandbox): ThreadOperationCandidate | null {
  const operationId = item.metadata?.operationId ?? ''
  const runId = item.metadata?.runId ?? ''
  const workspaceId = item.metadata?.workspaceId ?? ''
  if (!UUID_PATTERN.test(operationId) || !UUID_PATTERN.test(runId) || !UUID_PATTERN.test(workspaceId)) return null
  const startedAt = Date.parse(item.startedAt)
  return { item, operationId, runId, workspaceId, startedAt: Number.isFinite(startedAt) ? startedAt : Number.MAX_SAFE_INTEGER }
}

/** Verify every candidate's operation/run/workspace tuple in one query. The
 * operation account receipt is owner-keyed and deliberately survives workspace
 * deletion; run and machine rows are only supporting evidence, not custody
 * prerequisites. Missing rows therefore mean the create is superseded, while a
 * present but mismatched row remains report-only rather than a kill decision. */
async function threadOperationOwnerships(database: Pick<Pool, 'query'>, candidates: ThreadOperationCandidate[]) {
  const owned = new Map<string, ThreadOperationOwnership>()
  for (let offset = 0; offset < candidates.length; offset += 500) {
    const batch = candidates.slice(offset, offset + 500)
    const statement = new PgDialect().sqlToQuery(sql`SELECT input."sandboxId",a."ownerId",a.scope,
        r.id AS "existingRunId",r."workspaceId" AS "runWorkspaceId",m."workspaceId" AS "machineWorkspaceId",
        m."operationId" AS "currentOperationId",m."sandboxId" AS "currentSandboxId",m.state AS "currentState"
      FROM unnest(${sql.param(batch.map(candidate => candidate.item.sandboxID))}::text[],${sql.param(batch.map(candidate => candidate.operationId))}::text[],
        ${sql.param(batch.map(candidate => candidate.runId))}::text[]) AS input("sandboxId","operationId","runId")
      LEFT JOIN e2b_resource_accounts a ON a.kind='operation' AND a.id=input."operationId"
      LEFT JOIN ${agentRuns} r ON r.id=input."runId"::uuid AND r."userId"=a."ownerId"
      LEFT JOIN thread_machines m ON m."runId"=input."runId"::uuid AND m."ownerId"=a."ownerId"
        AND (r.id IS NULL OR m."workspaceId"=r."workspaceId")`)
    const rows = (await database.query<ThreadOperationOwnership>(statement.sql, statement.params)).rows
    for (const row of rows) owned.set(row.sandboxId, row)
  }
  return owned
}

/** A listed thread sandbox whose operation no longer owns a live machine row can
 * never become legitimate later: operation IDs are create idempotency keys, not
 * reusable custody tokens. Verify the operation/run/workspace tuple against the
 * durable account receipt before binding and killing it. A still-current empty
 * row is left to lifecycle recovery, which can adopt that exact operation. */
async function retireSupersededThreadOrphans(database: Pick<Pool, 'query'>, items: ListedSandbox[]) {
  const retired: string[] = []
  const ambiguous: string[] = []
  const candidates = items.flatMap(item => {
    const candidate = threadOperationCandidate(item)
    return candidate ? [candidate] : []
  })
  const ownership = await threadOperationOwnerships(database, candidates)
  const operationCounts = new Map<string, number>()
  for (const candidate of candidates) operationCounts.set(candidate.operationId, (operationCounts.get(candidate.operationId) ?? 0) + 1)
  const actionable = candidates.flatMap(candidate => {
    const row = ownership.get(candidate.item.sandboxID)
    if (!row?.ownerId || !row.scope) return []
    if (row.existingRunId && row.runWorkspaceId !== candidate.workspaceId) return []
    if (row.machineWorkspaceId && row.machineWorkspaceId !== candidate.workspaceId) return []
    const hasMachine = Boolean(row.currentOperationId)
    const sameOperation = hasMachine && Boolean(row.existingRunId) && row.currentOperationId === candidate.operationId && row.currentState !== 'ended'
    if (sameOperation && (row.currentSandboxId == null || row.currentSandboxId === candidate.item.sandboxID)) {
      if ((operationCounts.get(candidate.operationId) ?? 0) > 1) ambiguous.push(candidate.item.sandboxID)
      return []
    }
    // Missing run/machine evidence is not uncertainty here: it is exactly what
    // workspace deletion leaves behind. The owner-keyed operation receipt still
    // proves Mikka created this object, so it must enter cleanup custody.
    return [{ candidate, row }]
  }).sort((left, right) => left.candidate.startedAt - right.candidate.startedAt || left.candidate.item.sandboxID.localeCompare(right.candidate.item.sandboxID))

  for (const { candidate, row } of actionable.slice(0, AUTOMATIC_THREAD_CLEANUP_LIMIT)) {
    const item = candidate.item
    const startedAt = Date.parse(item.startedAt)
    try {
      const ownerId = row.ownerId
      const scope = row.scope
      if (!ownerId || !scope) continue
      const account = await e2bCreateAccount(ownerId, candidate.operationId, scope, database)
      await bindE2BResource(ownerId, 'sandbox', item.sandboxID, account.scope, database)
      try {
        await recordE2BComputeSandbox(ownerId, candidate.operationId, item.sandboxID, Number.isFinite(startedAt) ? new Date(startedAt) : undefined, undefined, database)
      } catch (error) {
        if (!(error instanceof E2BKeyError && error.code === 'e2b_unavailable')) throw error
      }
      await killSandboxWithRetry(database, ownerId, item.sandboxID, teardownKill)
      retired.push(item.sandboxID)
    } catch (error) {
      logCodedError(new CodedError('orphan_thread_sandbox_cleanup_failed', { cause: error }), { sandboxId: item.sandboxID, operationId: candidate.operationId })
    }
  }
  return { retired, ambiguous, deferred: actionable.slice(AUTOMATIC_THREAD_CLEANUP_LIMIT).map(({ candidate }) => candidate.item.sandboxID) }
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
  const list = options.list ?? ((key, next) => listPage(key, next, env)), now = options.now ?? Date.now()
  const listedById = new Map<string, ListedSandbox>()
  let next: string | null = null
  const seenTokens = new Set<string>()
  do {
    const result: { items: ListedSandbox[]; next: string | null } = await list(apiKey, next ?? undefined)
    for (const item of result.items) if (!listedById.has(item.sandboxID)) listedById.set(item.sandboxID, item)
    next = result.next
    if (next) {
      if (seenTokens.has(next)) throw new CodedError('e2b_sandbox_list_failed', { detail: 'duplicate_cursor' })
      seenTokens.add(next)
    }
  } while (next)
  const listed = [...listedById.values()]
  const mikka = listed.filter(item => MIKKA_APPLICATIONS.has(item.metadata?.application ?? ''))
  const candidates = mikka.filter(item => now - Date.parse(item.startedAt) > GRACE_MS).map(item => item.sandboxID)
  const inventoryIds = mikka.map(item => item.sandboxID)
  const known = new Set<string>()
  for (let offset = 0; offset < inventoryIds.length; offset += 1000) {
    const rows = (await database.query<{ sandboxId: string }>(`
      SELECT "sandboxId" FROM thread_machines WHERE "sandboxId"=ANY($1::text[])
      UNION SELECT "sandboxId" FROM cloud_machines WHERE "sandboxId"=ANY($1::text[])
      UNION SELECT "sandboxId" FROM thread_machine_sessions WHERE "sandboxId"=ANY($1::text[])
      UNION SELECT "sandboxId" FROM coding_review_sessions WHERE "sandboxId"=ANY($1::text[])
      UNION SELECT "sandboxId" FROM environment_snapshots WHERE "sandboxId"=ANY($1::text[])
      UNION SELECT "sandboxId" FROM sandbox_kill_retries WHERE "sandboxId"=ANY($1::text[])`, [inventoryIds.slice(offset, offset + 1000)])).rows
    for (const row of rows) known.add(row.sandboxId)
  }
  const cleanup = await retireSupersededThreadOrphans(database,
    mikka.filter(item => item.metadata?.application === 'mikka-thread' && !known.has(item.sandboxID)))
  const retiredSet = new Set(cleanup.retired)
  const orphans = candidates.filter(id => !known.has(id) && !retiredSet.has(id)).sort()
  const stuck = (await database.query<{ sandboxId: string }>(
    'SELECT "sandboxId" FROM sandbox_kill_retries WHERE attempts>=$1 ORDER BY "createdAt","sandboxId" LIMIT 50', [STUCK_KILL_ATTEMPTS])).rows.map(row => row.sandboxId)
  if (orphans.length || cleanup.retired.length || stuck.length || cleanup.ambiguous.length || cleanup.deferred.length) logCodedError(new CodedError('orphan_sandboxes_found'), {
    orphans: orphans.length, retired: cleanup.retired.length, stuck: stuck.length, ambiguous: cleanup.ambiguous.length, deferred: cleanup.deferred.length,
    orphanIds: orphans.slice(0, 50).join(','), retiredIds: cleanup.retired.join(','), stuckIds: stuck.join(','), ambiguousIds: cleanup.ambiguous.join(','), deferredIds: cleanup.deferred.join(','),
  })
  return { listed: listed.length, orphans, retired: cleanup.retired, stuck, ambiguous: cleanup.ambiguous, deferred: cleanup.deferred }
}
