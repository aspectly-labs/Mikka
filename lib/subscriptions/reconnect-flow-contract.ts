/**
 * Canonical 5-path Subscription Reconnect & Credential Rotation Contract
 * (Mikka #4074, #2506, #3484).
 *
 * Invariants:
 * 1. Covers all 5 Mikka subscription routes (`codex_cli`, `claude_code_cli`,
 *    `codex_cpa`, `claude_cpa`, `openai_siwc`) per Alex's 2026-12-06 directive.
 * 2. Strict personal scope isolation (ADR 2026-11-17): only the connection's
 *    owner may initiate reconnect or rotate credentials; cross-member attempts
 *    and cross-account credential mixing are refused fail-closed.
 * 3. Monotonic revision fencing: every reconnect or rotation strictly increments
 *    `connectionRevision`, invalidating all stale bindings and prior leases.
 * 4. No secondary permission approval (ADR 2026-11-27-1615): provider sign-in
 *    is the sole authorization; Mikka never adds a second Allow/Ask/Deny gate.
 */

export const SUBSCRIPTION_RECONNECT_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionReconnectRoute = (typeof SUBSCRIPTION_RECONNECT_ROUTES)[number]

export type SubscriptionSignInFlow = 'device_code' | 'callback_handoff' | 'oauth_pkce'

export type ReconnectRefusalCode =
  | 'CROSS_MEMBER_RECONNECT_FORBIDDEN'
  | 'INVALID_REVISION'
  | 'PROVIDER_MISMATCH'
  | 'ACCOUNT_MISMATCH_FORBIDDEN'
  | 'ATTEMPT_EXPIRED'
  | 'SECONDARY_APPROVAL_FORBIDDEN'

export interface SubscriptionReconnectInput {
  readonly connectionId: string
  readonly route: SubscriptionReconnectRoute
  readonly connectionOwnerId: string
  readonly actorUserId: string
  readonly currentRevision: number
  readonly connectionState: 'connected' | 'pending' | 'reconnect_required' | 'disconnected'
  readonly attemptExpiresAt?: string | null
  readonly now?: number
  /** Defensive guard: callers must never request a secondary Mikka permission approval. */
  readonly requireSecondaryApproval?: boolean
}

export type SubscriptionReconnectDecision =
  | {
      readonly allowed: true
      readonly route: SubscriptionReconnectRoute
      readonly provider: 'openai' | 'anthropic'
      readonly flow: SubscriptionSignInFlow
      readonly nextRevision: number
      readonly invalidatePriorBindings: true
      readonly clearStaleQuota: true
      readonly requiresSecondaryPermissionApproval: false
    }
  | {
      readonly allowed: false
      readonly code: ReconnectRefusalCode
      readonly reason: string
      readonly requiresSecondaryPermissionApproval: false
    }

export interface CredentialRotationInput {
  readonly connectionId: string
  readonly route: SubscriptionReconnectRoute
  readonly connectionOwnerId: string
  readonly actorUserId: string
  readonly currentRevision: number
  readonly expectedProvider: 'openai' | 'anthropic'
  readonly expectedAccountId: string
  readonly incomingAccountId: string
  readonly incomingProvider: 'openai' | 'anthropic'
}

export type CredentialRotationDecision =
  | {
      readonly allowed: true
      readonly route: SubscriptionReconnectRoute
      readonly nextRevision: number
      readonly invalidatePriorLeases: true
      readonly requiresSecondaryPermissionApproval: false
    }
  | {
      readonly allowed: false
      readonly code: ReconnectRefusalCode
      readonly reason: string
      readonly requiresSecondaryPermissionApproval: false
    }

const ROUTE_SIGN_IN_META: Readonly<
  Record<
    SubscriptionReconnectRoute,
    { readonly provider: 'openai' | 'anthropic'; readonly flow: SubscriptionSignInFlow }
  >
> = Object.freeze({
  codex_cli: { provider: 'openai', flow: 'device_code' },
  claude_code_cli: { provider: 'anthropic', flow: 'callback_handoff' },
  codex_cpa: { provider: 'openai', flow: 'device_code' },
  claude_cpa: { provider: 'anthropic', flow: 'callback_handoff' },
  openai_siwc: { provider: 'openai', flow: 'oauth_pkce' },
})

function refuse(code: ReconnectRefusalCode, reason: string) {
  return {
    allowed: false as const,
    code,
    reason,
    requiresSecondaryPermissionApproval: false as const,
  }
}

function hasValidPositiveRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision >= 1
}

/**
 * Evaluates a user-initiated reconnect across any of the 5 subscription paths.
 */
export function evaluateSubscriptionReconnect(
  input: SubscriptionReconnectInput,
): SubscriptionReconnectDecision {
  if (input.requireSecondaryApproval === true) {
    return refuse(
      'SECONDARY_APPROVAL_FORBIDDEN',
      'Secondary Mikka permission approvals are prohibited by ADR 2026-11-27-1615.',
    )
  }
  if (!input.connectionOwnerId || input.actorUserId !== input.connectionOwnerId) {
    return refuse(
      'CROSS_MEMBER_RECONNECT_FORBIDDEN',
      'Only the subscription owner may reconnect their personal subscription.',
    )
  }
  if (!hasValidPositiveRevision(input.currentRevision)) {
    return refuse('INVALID_REVISION', 'Connection revision must be a positive safe integer.')
  }
  if (input.connectionState === 'pending' && input.attemptExpiresAt) {
    const now = input.now ?? Date.now()
    const expiresMs = Date.parse(input.attemptExpiresAt)
    if (!Number.isFinite(expiresMs) || expiresMs <= now) {
      return refuse(
        'ATTEMPT_EXPIRED',
        'Pending sign-in attempt has expired; start a fresh reconnect revision.',
      )
    }
  }

  const meta = ROUTE_SIGN_IN_META[input.route]
  return {
    allowed: true,
    route: input.route,
    provider: meta.provider,
    flow: meta.flow,
    nextRevision: input.currentRevision + 1,
    invalidatePriorBindings: true,
    clearStaleQuota: true,
    requiresSecondaryPermissionApproval: false,
  }
}

/**
 * Evaluates an in-place credential rotation/refresh, preventing cross-member
 * execution, provider mismatch, and cross-account credential mixing.
 */
export function evaluateCredentialRotation(
  input: CredentialRotationInput,
): CredentialRotationDecision {
  if (!input.connectionOwnerId || input.actorUserId !== input.connectionOwnerId) {
    return refuse(
      'CROSS_MEMBER_RECONNECT_FORBIDDEN',
      'Only the subscription owner may rotate credentials for their connection.',
    )
  }
  if (!hasValidPositiveRevision(input.currentRevision)) {
    return refuse('INVALID_REVISION', 'Connection revision must be a positive safe integer.')
  }
  const routeProvider = ROUTE_SIGN_IN_META[input.route].provider
  if (input.expectedProvider !== routeProvider || input.incomingProvider !== routeProvider) {
    return refuse(
      'PROVIDER_MISMATCH',
      `Credential provider mismatch for route ${input.route}.`,
    )
  }
  const expectedAccount = input.expectedAccountId.trim()
  const incomingAccount = input.incomingAccountId.trim()
  if (!expectedAccount || !incomingAccount || expectedAccount !== incomingAccount) {
    return refuse(
      'ACCOUNT_MISMATCH_FORBIDDEN',
      'In-place credential rotation cannot switch to a different upstream account.',
    )
  }

  return {
    allowed: true,
    route: input.route,
    nextRevision: input.currentRevision + 1,
    invalidatePriorLeases: true,
    requiresSecondaryPermissionApproval: false,
  }
}
