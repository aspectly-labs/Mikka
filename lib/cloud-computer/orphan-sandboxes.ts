import 'server-only'
import type { Pool } from 'pg'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { isCloudEdition } from '@/lib/edition'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'

/** The `application` metadata of every sandbox Mikka creates (thread-machines, computer/e2b-provider, environment builds). */
const MIKKA_APPLICATIONS = new Set(['mikka', 'mikka-thread', 'mikka-environment-build'])
/** A new sandbox is recorded only after its create returns: younger ones are not judged yet. */
const GRACE_MS = 30 * 60_000
/** A kill retried this often (about a day and a half, with its growing wait) is reported as stuck. */
export const STUCK_KILL_ATTEMPTS = 12
const PAGE_LIMIT = 20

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

/**
 * Report only, never a kill. Finds the sandboxes the instance E2B account still
 * runs or keeps paused that no machine row and no pending kill knows: their data
 * is gone, they are not. Also the kills that keep failing. Both go to monitoring
 * as one coded error with their ids, so a leftover machine is seen within one
 * sweep instead of found on the bill. Sandboxes on a person's own E2B key cannot
 * be listed here; their kills report through sandbox_kill_failed and the stuck list.
 * Runs on Cloud with an instance key only; elsewhere it returns null.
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
  const candidates = listed
    .filter(item => MIKKA_APPLICATIONS.has(item.metadata?.application ?? '') && now - Date.parse(item.startedAt) > GRACE_MS)
    .map(item => item.sandboxID)
  const known = new Set(candidates.length ? (await database.query<{ sandboxId: string }>(`
    SELECT "sandboxId" FROM thread_machines WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM cloud_machines WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM thread_machine_sessions WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM coding_review_sessions WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM environment_snapshots WHERE "sandboxId"=ANY($1::text[])
    UNION SELECT "sandboxId" FROM sandbox_kill_retries WHERE "sandboxId"=ANY($1::text[])`, [candidates])).rows.map(row => row.sandboxId) : [])
  const orphans = candidates.filter(id => !known.has(id)).sort()
  const stuck = (await database.query<{ sandboxId: string }>(
    'SELECT "sandboxId" FROM sandbox_kill_retries WHERE attempts>=$1 ORDER BY "createdAt","sandboxId" LIMIT 50', [STUCK_KILL_ATTEMPTS])).rows.map(row => row.sandboxId)
  if (orphans.length || stuck.length) logCodedError(new CodedError('orphan_sandboxes_found'), {
    orphans: orphans.length, stuck: stuck.length, orphanIds: orphans.slice(0, 50).join(','), stuckIds: stuck.join(','), listTruncated: Boolean(next),
  })
  return { listed: listed.length, orphans, stuck }
}
