import { abortable } from '@mikka/protocol/web-url-policy'
import { runtimeEnv } from '@/lib/env/server'
import { afterJob } from '@/lib/background'
import { CloudServiceError } from '@/lib/cloud-services/errors'
import { relayOfficialGitHubWebhook } from './official-cloud-relay'

/** The deadline may expire inside a store transaction, not only before one
 * starts. An interrupted write never commits, so the durable lease stays
 * retryable exactly as if the post-deadline check had fired first. */
const deadlineExceeded = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'TimeoutError'
  || error instanceof Error && error.cause instanceof DOMException && (error.cause as DOMException).name === 'TimeoutError'
import { claimOfficialGitHubRelay, cleanOfficialGitHubRelays, finishOfficialGitHubRelay, nextOfficialGitHubRelay,
  officialRelayStage, openOfficialGitHubRelay, OfficialRelayError, type RelayDatabase, type RelayFailure } from './official-relay-store'

type Options = { database?: RelayDatabase; env?: Readonly<Record<string, string | undefined>>; send?: typeof fetch; deadline?: number; signal?: AbortSignal }
export type OfficialRelayRecoveryResult = { enabled: boolean; claimed: number; delivered: number; failed: number; deferred: number; expired: number; purged: number }

/** The same processor serves the fixed-kind durable timer and the existing
 * hourly fallback. Neither caller can choose a row, target, tenant or payload. */
export async function recoverOfficialGitHubRelays(options: Options = {}): Promise<OfficialRelayRecoveryResult> {
  const stage = officialRelayStage(options.env)
  const result: OfficialRelayRecoveryResult = { enabled: stage !== null, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 }
  if (!stage) return result
  const deadline = Math.min(options.deadline ?? Infinity, Date.now() + 35_000)
  if (deadline <= Date.now()) return result
  const budget = { deadline, signal: options.signal }
  const database = options.database ?? (await import('@/lib/db')).pool
  Object.assign(result, await cleanOfficialGitHubRelays(database, stage, budget))
  for (let count = 0; count < 4 && Date.now() < deadline; count++) {
    let row: Awaited<ReturnType<typeof claimOfficialGitHubRelay>>
    try {
      row = await claimOfficialGitHubRelay(database, stage, budget)
    } catch (error) {
      if (!deadlineExceeded(error)) throw error
      break
    }
    if (!row) break
    result.claimed++
    let failure: RelayFailure | null = null
    try {
      const env = options.env ?? runtimeEnv()
      const delivery = openOfficialGitHubRelay(row, env)
      const remaining = Math.min(deadline, row.leaseUntil.getTime(), row.expiresAt.getTime(), Date.now() + 8_000) - Date.now()
      if (remaining <= 0) throw new OfficialRelayError('network')
      const timeout = AbortSignal.timeout(Math.ceil(remaining))
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      const send: typeof fetch = (input, init) => (options.send ?? fetch)(input, { ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })
      // Bound body cancellation too. The actual fetch receives the same signal;
      // a late collaborator result has no access to the fenced completion write.
      await abortable(() => relayOfficialGitHubWebhook(delivery, { env, send }), signal)
    } catch (error) {
      failure = error instanceof OfficialRelayError && error.detail && error.detail !== 'conflict' ? error.detail
        : error instanceof CloudServiceError && error.detail === 'response' ? 'response' : 'network'
    }
    // An exhausted caller cannot start a post-deadline completion transaction.
    // The durable lease remains retryable; a later owner reclaims it normally.
    if (options.signal?.aborted || Date.now() >= deadline) {
      result.deferred++
      if (failure) result.failed++
      break
    }
    let finished = false
    try {
      finished = await finishOfficialGitHubRelay(database, row, failure, budget)
    } catch (error) {
      if (!deadlineExceeded(error)) throw error
      result.deferred++
      if (failure) result.failed++
      continue
    }
    if (!finished) result.deferred++
    else if (failure) result.failed++
    else result.delivered++
  }
  return result
}

export async function officialGitHubRelayNextDue(options: Pick<Options, 'database' | 'env' | 'deadline' | 'signal'> = {}): Promise<number | null> {
  const stage = officialRelayStage(options.env)
  if (!stage) return null
  return nextOfficialGitHubRelay(options.database ?? (await import('@/lib/db')).pool, stage,
    { deadline: options.deadline ?? Date.now() + 2_000, signal: options.signal })
}

/** Hourly recovery really drains committed rows before its best-effort hint.
 * A failed/stopped timer is not treated as the owner of unprocessed work. */
export async function reconcileOfficialGitHubRelays(options: Options = {}): Promise<OfficialRelayRecoveryResult> {
  const bounded = { ...options, deadline: Math.min(options.deadline ?? Infinity, Date.now() + 35_000) }
  const result = await recoverOfficialGitHubRelays(bounded)
  if (result.enabled && !options.signal?.aborted && Date.now() < bounded.deadline && await officialGitHubRelayNextDue(bounded) !== null) {
    const { armDueTimer } = await import('@/lib/due-timer')
    // Only a hint outlives this request. Its fixed kind has no receipt data or
    // completion capability; the existing hourly reader owns lost-hint recovery.
    afterJob('after:official-github-relay-wake', () => abortable(() => armDueTimer('official-github-relay'), AbortSignal.timeout(1_000)), { orRun: true })
  }
  return result
}
