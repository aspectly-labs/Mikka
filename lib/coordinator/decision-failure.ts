import { AsyncLocalStorage } from 'node:async_hooks'
import type { PaidResourceCode } from '@/lib/abuse/policy'

export const DECISION_FAILURE_REASONS = [
  'cancelled', 'billing_scope_missing', 'litellm_not_configured', 'admission_refused',
  'billing_refused', 'preparation_failed', 'decision_unavailable', 'classification_failed',
] as const
export type DecisionFailureReason = typeof DECISION_FAILURE_REASONS[number]
export type ObservedDecisionFailure = DecisionFailureReason | 'invalid_response'

export const DECISION_BILLING_FAILURE_CODES = [
  'verification_required', 'free_allowance_used', 'points_exhausted', 'platform_paused',
  'usage_in_progress', 'usage_concurrency_limit', 'usage_cost_unavailable',
  'usage_budget_exhausted', 'billing_authorization_revoked', '55P03', '57014', 'unknown',
] as const satisfies readonly (PaidResourceCode | '55P03' | '57014' | 'unknown')[]
export type DecisionBillingFailureCode = typeof DECISION_BILLING_FAILURE_CODES[number]

export const decisionFailureScope = new AsyncLocalStorage<{
  reason?: DecisionFailureReason
  onFailure?: (purpose: string, reason: ObservedDecisionFailure, billingCode?: DecisionBillingFailureCode) => void
}>()

export function observeDecisionFailure(purpose: string, reason: ObservedDecisionFailure, billingCode?: DecisionBillingFailureCode): void {
  try { decisionFailureScope.getStore()?.onFailure?.(purpose, reason, billingCode) }
  catch {
    // boundary-fallback: caller diagnostic observer failure must never alter or mask decision outcome
  }
}

export function recordDecisionFailure(purpose: string, reason: DecisionFailureReason, billingCode?: DecisionBillingFailureCode): null {
  const diagnostics = decisionFailureScope.getStore()
  if (diagnostics) diagnostics.reason = reason
  observeDecisionFailure(purpose, reason, billingCode)
  console.error('Decision unavailable', { purpose: purpose.replace(/[^a-z0-9_-]/gi, '').slice(0, 80), reason })
  return null
}
