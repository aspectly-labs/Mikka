import { sql, type SQL } from 'drizzle-orm'

const IDLE_DISALLOWED_STOP_REASONS = new Set(['device_lost', 'quota_exhausted', 'provider_failure'])

export interface SafePointSettlementInput {
  session?: string | null
  stopRequestedAt?: unknown
  pauseReason?: string | null
  stopReason?: string | null
  requiresNativeExit?: boolean
}

/**
 * Canonical predicate determining whether a run's native harness session has
 * reached a safe point for lease clearing, parking, review resume, handoff,
 * or retirement.
 *
 * - `'exited'` always proves the native process exited cleanly.
 * - `'idle'` proves the native process parked cleanly between turns ONLY when
 *   no stop was requested, native exit is not required, quota was not exhausted,
 *   and the run did not terminate due to `device_lost`, `quota_exhausted`, or
 *   `provider_failure`.
 */
export function isSafePointSettled(input: SafePointSettlementInput): boolean {
  if (input.session === 'exited') return true
  if (input.session !== 'idle') return false
  if (input.requiresNativeExit || input.stopRequestedAt) return false
  if (input.pauseReason === 'quota_exhausted') return false
  if (input.stopReason && IDLE_DISALLOWED_STOP_REASONS.has(input.stopReason)) return false
  return true
}

/** SQL boolean expression matching {@link isSafePointSettled} for an `agent_runs` alias. */
export function safePointSettledRawSql(alias: 'r' | 'p' = 'r'): string {
  return `(${alias}.report->'safePoint'->>'session'='exited' OR (${alias}.report->'safePoint'->>'session'='idle' AND ${alias}."stopRequestedAt" IS NULL AND ${alias}."pauseReason" IS DISTINCT FROM 'quota_exhausted' AND COALESCE(${alias}."stopReason",'') NOT IN ('device_lost','quota_exhausted','provider_failure')))`
}

/** Drizzle SQL fragment matching {@link isSafePointSettled} for an `agent_runs` alias. */
export function safePointSettledSql(alias: 'r' | 'p' = 'r'): SQL {
  return sql.raw(safePointSettledRawSql(alias))
}
