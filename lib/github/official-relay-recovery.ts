import { abortable } from '@mikka/protocol/web-url-policy'
import { runtimeEnv } from '@/lib/env/server'
import { CloudServiceError } from '@/lib/cloud-services/errors'
import { relayOfficialGitHubWebhook } from './official-cloud-relay'
import { claimOfficialGitHubRelay, cleanOfficialGitHubRelays, finishOfficialGitHubRelay, nextOfficialGitHubRelay,
  officialRelayStage, openOfficialGitHubRelay, OfficialRelayError, type RelayDatabase, type RelayFailure } from './official-relay-store'

type Options = { database?: RelayDatabase; env?: Readonly<Record<string, string | undefined>>; send?: typeof fetch; deadline?: number }
export type OfficialRelayRecoveryResult = { enabled: boolean; claimed: number; delivered: number; failed: number; deferred: number; expired: number; purged: number }

/** The same processor serves the fixed-kind durable timer and the existing
 * hourly fallback. Neither caller can choose a row, target, tenant or payload. */
export async function recoverOfficialGitHubRelays(options: Options = {}): Promise<OfficialRelayRecoveryResult> {
  const stage = officialRelayStage(options.env)
  const result: OfficialRelayRecoveryResult = { enabled: stage !== null, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 }
  if (!stage) return result
  const deadline = Math.min(options.deadline ?? Infinity, Date.now() + 35_000)
  if (deadline <= Date.now()) return result
  const database = options.database ?? (await import('@/lib/db')).pool
  Object.assign(result, await cleanOfficialGitHubRelays(database, stage))
  for (let count = 0; count < 4 && Date.now() < deadline; count++) {
    const row = await claimOfficialGitHubRelay(database, stage)
    if (!row) break
    result.claimed++
    let failure: RelayFailure | null = null
    try {
      const env = options.env ?? runtimeEnv()
      const delivery = openOfficialGitHubRelay(row, env)
      const remaining = Math.min(deadline, row.leaseUntil.getTime(), row.expiresAt.getTime(), Date.now() + 8_000) - Date.now()
      if (remaining <= 0) throw new OfficialRelayError('network')
      const signal = AbortSignal.timeout(Math.ceil(remaining))
      const send: typeof fetch = (input, init) => (options.send ?? fetch)(input, { ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal })
      // Bound body cancellation too. The actual fetch receives the same signal;
      // a late collaborator result has no access to the fenced completion write.
      await abortable(() => relayOfficialGitHubWebhook(delivery, { env, send }), signal)
    } catch (error) {
      failure = error instanceof OfficialRelayError && error.detail && error.detail !== 'conflict' ? error.detail
        : error instanceof CloudServiceError && error.detail === 'response' ? 'response' : 'network'
    }
    if (!await finishOfficialGitHubRelay(database, row, failure)) result.deferred++
    else if (failure) result.failed++
    else result.delivered++
  }
  return result
}

export async function officialGitHubRelayNextDue(options: Pick<Options, 'database' | 'env'> = {}): Promise<number | null> {
  const stage = officialRelayStage(options.env)
  if (!stage) return null
  return nextOfficialGitHubRelay(options.database ?? (await import('@/lib/db')).pool, stage)
}

/** Hourly recovery really drains committed rows before its best-effort hint.
 * A failed/stopped timer is not treated as the owner of unprocessed work. */
export async function reconcileOfficialGitHubRelays(options: Options = {}): Promise<OfficialRelayRecoveryResult> {
  const result = await recoverOfficialGitHubRelays(options)
  if (result.enabled && await officialGitHubRelayNextDue(options) !== null) {
    await (await import('@/lib/due-timer')).armDueTimer('official-github-relay')
  }
  return result
}
