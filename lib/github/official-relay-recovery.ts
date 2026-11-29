import { abortable } from '@mikka/protocol/web-url-policy'
import { runtimeEnv } from '@/lib/env/server'
import { afterJob } from '@/lib/background'
import { CloudServiceError } from '@/lib/cloud-services/errors'
import { MailboxError } from '@/lib/mailbox-error'
import { requestBudgetSignal, type RequestBudget } from '@/lib/request-budget'
import { relayOfficialGitHubWebhook } from './official-cloud-relay'
import { claimOfficialGitHubRelay, cleanOfficialGitHubRelays, finishOfficialGitHubRelay, nextOfficialGitHubRelay,
  officialRelayStage, openOfficialGitHubRelay, OfficialRelayError, type RelayDatabase, type RelayFailure } from './official-relay-store'

type Options = { database?: RelayDatabase; env?: Readonly<Record<string, string | undefined>>; send?: typeof fetch; deadline?: number; signal?: AbortSignal }
export type OfficialRelayRecoveryResult = { enabled: boolean; claimed: number; delivered: number; failed: number; deferred: number; expired: number; purged: number }
type RecoveryBudget = RequestBudget & { signal: AbortSignal }

function recoveryBudget(options: Options): RecoveryBudget {
  const deadline = Math.min(options.deadline ?? Infinity, Date.now() + 35_000)
  return { deadline, signal: options.signal?.aborted ? options.signal : deadline <= Date.now() ? AbortSignal.abort()
    : requestBudgetSignal({ deadline, signal: options.signal }, 35_000) }
}

function callerCancelledBeforeCommit(error: unknown, budget: RecoveryBudget): boolean {
  if (!budget.signal.aborted && Date.now() < budget.deadline) return false
  if (error instanceof MailboxError) return error.message === 'writeTransactionCancelled' && error.commitState === undefined
  return error instanceof DOMException && (
    error.name === 'TimeoutError' && error.message === 'Request deadline exceeded'
    || error === budget.signal.reason && (error.name === 'AbortError' || error.name === 'TimeoutError'))
}

/** The same processor serves the fixed-kind durable timer and the existing
 * hourly fallback. Neither caller can choose a row, target, tenant or payload. */
export async function recoverOfficialGitHubRelays(options: Options = {}): Promise<OfficialRelayRecoveryResult> {
  return recoverWithinBudget(options, recoveryBudget(options))
}

async function recoverWithinBudget(options: Options, budget: RecoveryBudget): Promise<OfficialRelayRecoveryResult> {
  const stage = officialRelayStage(options.env)
  const result: OfficialRelayRecoveryResult = { enabled: stage !== null, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 }
  if (!stage) return result
  const { deadline } = budget
  if (deadline <= Date.now()) return result
  const database = options.database ?? (await import('@/lib/db')).pool
  Object.assign(result, await cleanOfficialGitHubRelays(database, stage, budget))
  for (let count = 0; count < 4 && Date.now() < deadline; count++) {
    let row: Awaited<ReturnType<typeof claimOfficialGitHubRelay>>
    try { row = await claimOfficialGitHubRelay(database, stage, budget) }
    catch (error) { if (!callerCancelledBeforeCommit(error, budget)) throw error; break }
    if (!row) break
    result.claimed++
    let failure: RelayFailure | null = null
    try {
      const env = options.env ?? runtimeEnv()
      const delivery = openOfficialGitHubRelay(row, env)
      const remaining = Math.min(row.leaseUntil.getTime(), row.expiresAt.getTime(), Date.now() + 8_000) - Date.now()
      if (remaining <= 0) throw new OfficialRelayError('network')
      const timeout = AbortSignal.timeout(Math.ceil(remaining))
      const signal = AbortSignal.any([budget.signal, timeout])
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
    if (budget.signal.aborted || Date.now() >= deadline) {
      result.deferred++
      if (failure) result.failed++
      break
    }
    try {
      if (!await finishOfficialGitHubRelay(database, row, failure, budget)) result.deferred++
      else if (failure) result.failed++
      else result.delivered++
    } catch (error) {
      // Cancellation can arrive after the preceding check while PostgreSQL
      // owns the completion. Only a known pre-COMMIT cancellation is deferred;
      // uncertain commits, cleanup failures and unrelated SQL errors still fail.
      if (!callerCancelledBeforeCommit(error, budget)) throw error
      result.deferred++
      if (failure) result.failed++
      break
    }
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
  const budget = recoveryBudget(options)
  const result = await recoverWithinBudget(options, budget)
  if (!result.enabled || budget.signal.aborted || Date.now() >= budget.deadline) return result
  let next: number | null
  try { next = await officialGitHubRelayNextDue({ ...options, ...budget }) }
  catch (error) { if (callerCancelledBeforeCommit(error, budget)) return result; throw error }
  if (next !== null && !budget.signal.aborted && Date.now() < budget.deadline) {
    const { armDueTimer } = await import('@/lib/due-timer')
    // Only a hint outlives this request. Its fixed kind has no receipt data or
    // completion capability; the existing hourly reader owns lost-hint recovery.
    afterJob('after:official-github-relay-wake', () => abortable(() => armDueTimer('official-github-relay'), AbortSignal.timeout(1_000)), { orRun: true })
  }
  return result
}
