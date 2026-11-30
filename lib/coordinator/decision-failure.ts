import { AsyncLocalStorage } from 'node:async_hooks'

export const DECISION_FAILURE_REASONS = [
  'cancelled', 'billing_scope_missing', 'litellm_not_configured', 'admission_refused',
  'billing_refused', 'preparation_failed', 'decision_unavailable', 'classification_failed',
] as const
export type DecisionFailureReason = typeof DECISION_FAILURE_REASONS[number]
export type ObservedDecisionFailure = DecisionFailureReason | 'invalid_response'

export const decisionFailureScope = new AsyncLocalStorage<{
  reason?: DecisionFailureReason
  onFailure?: (purpose: string, reason: ObservedDecisionFailure) => void
}>()

export function observeDecisionFailure(purpose: string, reason: ObservedDecisionFailure): void {
  try { decisionFailureScope.getStore()?.onFailure?.(purpose, reason) }
  catch { /* diagnostics never change the decision */ }
}

export function recordDecisionFailure(purpose: string, reason: DecisionFailureReason): null {
  const diagnostics = decisionFailureScope.getStore()
  if (diagnostics) diagnostics.reason = reason
  observeDecisionFailure(purpose, reason)
  console.error('Decision unavailable', { purpose: purpose.replace(/[^a-z0-9_-]/gi, '').slice(0, 80), reason })
  return null
}
