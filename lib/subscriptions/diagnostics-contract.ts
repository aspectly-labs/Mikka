/**
 * Canonical 5-path Subscription Diagnostics Snapshot & Error Taxonomy Contract
 * (Mikka #4074, #2506, #3484).
 *
 * Invariants:
 * 1. Covers all 5 Mikka subscription routes (`codex_cli`, `claude_code_cli`,
 *    `codex_cpa`, `claude_cpa`, `openai_siwc`) per Alex's 2026-12-06 directive.
 * 2. Strict secret redaction: diagnostic snapshots retain only safe error codes,
 *    names, categories, and masked hints — never raw tokens, headers, cookies,
 *    or upstream response bodies.
 * 3. Owner-only isolation (ADR 2026-11-17) and zero silent paid fallback (#4076).
 */

export const SUBSCRIPTION_DIAGNOSTIC_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionDiagnosticRoute = (typeof SUBSCRIPTION_DIAGNOSTIC_ROUTES)[number]

export const SUBSCRIPTION_ERROR_CATEGORIES = [
  'auth_expired',
  'quota_or_rate_limit',
  'isolation_or_scope',
  'upstream_transient',
  'request_invalid',
  'unknown',
] as const
export type SubscriptionErrorCategory = (typeof SUBSCRIPTION_ERROR_CATEGORIES)[number]

export type DiagnosticUserAction =
  | 'reconnect'
  | 'wait_for_reset'
  | 'retry'
  | 'check_scope'
  | 'fix_request'
  | 'contact_support'

export interface SubscriptionErrorClassification {
  readonly category: SubscriptionErrorCategory
  readonly code: string
  readonly retryable: boolean
  readonly requiresReconnect: boolean
  readonly userAction: DiagnosticUserAction
  readonly allowSilentPaidFallback: false
}

export interface SubscriptionDiagnosticInput {
  readonly connectionId: string
  readonly ownerId: string
  readonly route: SubscriptionDiagnosticRoute
  readonly revision: number
  readonly observedAt: string
  readonly accountHint?: string | null
  readonly errorName?: string | null
  readonly errorCode?: string | null
  readonly httpStatus?: number | null
  readonly latencyMs?: number | null
}

export interface SubscriptionDiagnosticSnapshot {
  readonly connectionId: string
  readonly ownerId: string
  readonly route: SubscriptionDiagnosticRoute
  readonly provider: 'openai' | 'anthropic'
  readonly execution: 'native' | 'model'
  readonly revision: number
  readonly observedAt: string
  readonly maskedAccountHint: string | null
  readonly latencyMs: number | null
  readonly error: {
    readonly name: string
    readonly code: string
    readonly category: SubscriptionErrorCategory
    readonly retryable: boolean
    readonly requiresReconnect: boolean
    readonly userAction: DiagnosticUserAction
  } | null
  readonly allowSilentPaidFallback: false
  readonly redacted: true
}

const ROUTE_META: Readonly<
  Record<SubscriptionDiagnosticRoute, { readonly provider: 'openai' | 'anthropic'; readonly execution: 'native' | 'model' }>
> = Object.freeze({
  codex_cli: { provider: 'openai', execution: 'native' },
  claude_code_cli: { provider: 'anthropic', execution: 'native' },
  codex_cpa: { provider: 'openai', execution: 'model' },
  claude_cpa: { provider: 'anthropic', execution: 'model' },
  openai_siwc: { provider: 'openai', execution: 'model' },
})

const AUTH_CODES: ReadonlySet<string> = new Set([
  'reconnect_required',
  'acquire_expired',
  'pending_auth',
  'disconnected',
  'stale_binding',
  'token_expired',
  'unauthorized',
])

const QUOTA_CODES: ReadonlySet<string> = new Set([
  'quota_exhausted',
  'quota_unknown',
  'rate_limited',
  'too_many_requests',
])

const ISOLATION_CODES: ReadonlySet<string> = new Set([
  'account_unavailable',
  'binding_mismatch',
  'binding_required',
  'isolation_required',
  'billing_unverified',
  'cross_member_forbidden',
])

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'backend_unavailable',
  'worker_timeout',
  'upstream_5xx',
  'connection_reset',
])

const INVALID_CODES: ReadonlySet<string> = new Set([
  'payload_too_large',
  'route_not_allowed_for_binding',
  'invalid_request',
  'model_not_supported',
])

const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/

const SECRET_PATTERN =
  /(?:bearer\s+\S+|sk-[a-z0-9_-]{10,}|eyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{16,}|xox[baprs]-[a-zA-Z0-9-]{10,}|(?:access_token|refresh_token|client_secret|api_key|authorization|cookie|password)\s*[:=]\s*\S+)/gi

function makeClassification(
  category: SubscriptionErrorCategory,
  code: string,
  retryable: boolean,
  requiresReconnect: boolean,
  userAction: DiagnosticUserAction,
): SubscriptionErrorClassification {
  return {
    category,
    code,
    retryable,
    requiresReconnect,
    userAction,
    allowSilentPaidFallback: false,
  }
}

/** Sanitizes an error name or code to a safe short identifier (never raw messages or secrets). */
export function sanitizeDiagnosticCode(raw: string | null | undefined, fallback = 'unknown'): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || SECRET_PATTERN.test(trimmed) || !SAFE_IDENTIFIER.test(trimmed)) {
    SECRET_PATTERN.lastIndex = 0
    return fallback
  }
  SECRET_PATTERN.lastIndex = 0
  return trimmed
}

/** Masks an account hint (e.g. email or handle) while redacting any secret-like content. */
export function maskAccountHint(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return null
  SECRET_PATTERN.lastIndex = 0
  if (SECRET_PATTERN.test(trimmed)) {
    SECRET_PATTERN.lastIndex = 0
    return '[redacted]'
  }
  const atIndex = trimmed.indexOf('@')
  if (atIndex > 0) {
    const local = trimmed.slice(0, atIndex)
    const domain = trimmed.slice(atIndex + 1)
    const prefix = local.slice(0, Math.min(2, local.length))
    return `${prefix}***@${domain}`
  }
  if (trimmed.length <= 4) return '***'
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`
}

/** Classifies a subscription error code and/or HTTP status into a deterministic category. */
export function classifySubscriptionDiagnosticError(input: {
  readonly code?: string | null
  readonly httpStatus?: number | null
}): SubscriptionErrorClassification {
  const code = sanitizeDiagnosticCode(input.code, 'unknown')
  const normalized = code.toLowerCase()
  const status = input.httpStatus ?? null

  if (AUTH_CODES.has(normalized) || status === 401) {
    return makeClassification('auth_expired', code, false, true, 'reconnect')
  }
  if (QUOTA_CODES.has(normalized) || status === 429) {
    return makeClassification('quota_or_rate_limit', code, true, false, 'wait_for_reset')
  }
  if (ISOLATION_CODES.has(normalized) || status === 403) {
    return makeClassification('isolation_or_scope', code, false, false, 'check_scope')
  }
  if (TRANSIENT_CODES.has(normalized) || (status !== null && status >= 500 && status <= 599)) {
    return makeClassification('upstream_transient', code, true, false, 'retry')
  }
  if (INVALID_CODES.has(normalized) || (status !== null && status >= 400 && status < 500)) {
    return makeClassification('request_invalid', code, false, false, 'fix_request')
  }
  return makeClassification('unknown', code, false, false, 'contact_support')
}

/** Builds a redacted, secret-free diagnostic snapshot for any of the 5 subscription paths. */
export function buildSubscriptionDiagnosticSnapshot(
  input: SubscriptionDiagnosticInput,
): SubscriptionDiagnosticSnapshot {
  const meta = ROUTE_META[input.route]
  const hasError = Boolean(input.errorCode || input.errorName || (input.httpStatus && input.httpStatus >= 400))
  const classification = hasError
    ? classifySubscriptionDiagnosticError({ code: input.errorCode, httpStatus: input.httpStatus })
    : null
  const latencyMs =
    typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
      ? Math.round(input.latencyMs)
      : null

  return Object.freeze({
    connectionId: input.connectionId,
    ownerId: input.ownerId,
    route: input.route,
    provider: meta.provider,
    execution: meta.execution,
    revision: input.revision,
    observedAt: input.observedAt,
    maskedAccountHint: maskAccountHint(input.accountHint),
    latencyMs,
    error: classification
      ? Object.freeze({
          name: sanitizeDiagnosticCode(input.errorName, 'SubscriptionError'),
          code: classification.code,
          category: classification.category,
          retryable: classification.retryable,
          requiresReconnect: classification.requiresReconnect,
          userAction: classification.userAction,
        })
      : null,
    allowSilentPaidFallback: false,
    redacted: true,
  })
}

/** Filters diagnostic snapshots strictly to `viewerOwnerId` (owner-only isolation). */
export function filterDiagnosticSnapshotsForOwner(
  snapshots: readonly SubscriptionDiagnosticSnapshot[],
  viewerOwnerId: string,
): readonly SubscriptionDiagnosticSnapshot[] {
  const viewer = viewerOwnerId.trim()
  if (!viewer) return []
  return snapshots.filter((snap) => snap.ownerId === viewer)
}
