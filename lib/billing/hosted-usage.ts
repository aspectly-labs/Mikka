// Mikka 额度 usage and the points balance (card verification is history only, decision 2026-11-15-1900),
// as the backend reports them (#531, #558, #559).
import type { ActionFailureError } from '../action-error'
import { MICRO_USD_PER_POINT } from './points'

/** Every state `getHostedUsage` reports; a refused model call carries the same code. */
export const HOSTED_STATES = ['ready', 'verification_required', 'free_allowance_used', 'points_exhausted', 'platform_paused', 'usage_in_progress', 'usage_concurrency_limit', 'usage_cost_unavailable', 'usage_budget_exhausted', 'billing_authorization_revoked', 'billing_scope_missing', 'billing_owner_missing'] as const
type HostedState = (typeof HOSTED_STATES)[number]
export type HostedRefusal = Exclude<HostedState, 'ready'>

export interface HostedBalance {
  /** A verified card, a paid plan or a purchase. */
  verified: boolean
  /** Remaining one-off allowance, integer microdollars (USD 1 = 1,000,000). */
  free: number
  /** Remaining purchased points, converted to microdollars. */
  purchased: number
  /** Remaining paid-period credits. Optional while older clients are in use. */
  plan?: number
}

/**
 * The refusal code in a model failure, or null. Failure records carry the code
 * as the whole message or inside a longer one (`Error: verification_required`).
 */
export function hostedRefusal(message: string | null | undefined): HostedRefusal | null {
  if (!message) return null
  const match = /\b(verification_required|free_allowance_used|points_exhausted|platform_paused|usage_in_progress|usage_concurrency_limit|usage_cost_unavailable|usage_budget_exhausted|billing_authorization_revoked|billing_scope_missing|billing_owner_missing)\b/.exec(message)
  return match ? match[1] as HostedRefusal : null
}

// Model selection carries a safe refusal alongside the existing action code.
// Do not surface arbitrary action parameters or provider diagnostics.
export function hostedModelRefusal(error: ActionFailureError) {
  const reason = error.code === 'threadModelUnavailable' ? error.params?.reason : undefined
  return HOSTED_STATES.find(code => code !== 'ready' && code === reason)
}

/** Allowance and purchased points as one balance, rounded down so the screen never shows more than is left. */
export function balancePoints(balance: HostedBalance): number {
  return Math.floor(Math.max(0, balance.free + (balance.plan ?? 0) + balance.purchased) / MICRO_USD_PER_POINT)
}
