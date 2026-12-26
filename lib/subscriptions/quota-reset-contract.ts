/**
 * Canonical 5-path Subscription Quota Window Reset & Rate-Limit Backoff Contract
 * (Mikka #4074, #4076, #2506, #3484).
 *
 * Invariants:
 * 1. Covers all 5 Mikka subscription paths (`codex_cli`, `claude_code_cli`,
 *    `codex_cpa`, `claude_cpa`, `openai_siwc`) per Alex's 2026-12-06 directive.
 * 2. Zero silent paid fallback & zero cross-Agent fallback (#4076, ADR 2026-11-17):
 *    exhausted quota or upstream rate limits NEVER silently fall back to paid
 *    API credits or a different Agent harness.
 * 3. No local-clock quota manufacturing: crossing `resetsAt` since `observedAt`
 *    requires a fresh provider observation (`recheck_required`), never synthetic
 *    `available` status.
 * 4. Paid/on-demand meters (`api`, `on_demand`, `team_on_demand`) are never
 *    counted as free subscription capacity.
 */

export const SUBSCRIPTION_QUOTA_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionQuotaRoute = (typeof SUBSCRIPTION_QUOTA_ROUTES)[number]

export type QuotaWindowKind = 'five_hour' | 'weekly'
export type QuotaWindowMeter = 'subscription' | 'api' | 'on_demand' | 'team_on_demand'

export type SubscriptionQuotaWindowStatus =
  | 'available'
  | 'exhausted'
  | 'recheck_required'

export type SubscriptionQuotaAction =
  | 'proceed'
  | 'wait_for_reset'
  | 'probe_provider'

export const DEFAULT_QUOTA_FRESHNESS_MS = 60_000
export const DEFAULT_BACKOFF_BASE_MS = 2_000
export const DEFAULT_BACKOFF_MAX_MS = 300_000

const PAID_METERS: ReadonlySet<string> = new Set(['api', 'on_demand', 'team_on_demand'])

export interface SubscriptionQuotaWindow {
  readonly kind: QuotaWindowKind
  /** Normalized utilization in [0, 1]. Values >= 1 indicate exhaustion. */
  readonly used: number
  readonly resetsAt: string | null
  readonly meter?: QuotaWindowMeter
  /** Optional model scope label; null/undefined means account-wide window. */
  readonly modelScope?: string | null
}

export interface SubscriptionQuotaEvaluationInput {
  readonly route: SubscriptionQuotaRoute
  readonly observedAt: string | null | undefined
  readonly windows: readonly SubscriptionQuotaWindow[]
  readonly targetModelScope?: string | null
  readonly now?: number
  readonly freshnessWindowMs?: number
}

export interface SubscriptionQuotaEvaluation {
  readonly route: SubscriptionQuotaRoute
  readonly status: SubscriptionQuotaWindowStatus
  readonly action: SubscriptionQuotaAction
  /** Latest reset timestamp across all exhausted applicable windows, or null. */
  readonly earliestResumeAt: string | null
  /** Milliseconds until `earliestResumeAt`, or null when not waiting on a reset. */
  readonly retryAfterMs: number | null
  /** Hard invariant: subscription exhaustion never silently bills paid credits. */
  readonly allowSilentPaidFallback: false
  /** Hard invariant: subscription exhaustion never silently crosses Agent harnesses. */
  readonly allowCrossAgentFallback: false
}

export interface SubscriptionRateLimitInput {
  readonly route: SubscriptionQuotaRoute
  readonly attempt: number
  readonly retryAfterSeconds?: number | null
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
}

export interface SubscriptionRateLimitDecision {
  readonly route: SubscriptionQuotaRoute
  readonly backoffMs: number
  readonly source: 'provider_retry_after' | 'exponential_backoff'
  readonly allowSilentPaidFallback: false
  readonly allowCrossAgentFallback: false
}

function buildQuotaResult(
  route: SubscriptionQuotaRoute,
  status: SubscriptionQuotaWindowStatus,
  action: SubscriptionQuotaAction,
  earliestResumeAt: string | null,
  retryAfterMs: number | null,
): SubscriptionQuotaEvaluation {
  return {
    route,
    status,
    action,
    earliestResumeAt,
    retryAfterMs,
    allowSilentPaidFallback: false,
    allowCrossAgentFallback: false,
  }
}

function windowAppliesToTarget(
  window: SubscriptionQuotaWindow,
  targetModelScope: string | null | undefined,
): 'applicable' | 'irrelevant' | 'unknown' {
  if (!window.modelScope) return 'applicable'
  if (!targetModelScope) return 'unknown'
  return window.modelScope.trim().toLowerCase() === targetModelScope.trim().toLowerCase()
    ? 'applicable'
    : 'irrelevant'
}

/**
 * Evaluates subscription quota windows for a route and computes deterministic
 * reset / recheck guidance without ever authorizing silent paid fallback.
 */
export function evaluateSubscriptionQuotaWindows(
  input: SubscriptionQuotaEvaluationInput,
): SubscriptionQuotaEvaluation {
  const now = input.now ?? Date.now()
  const freshnessWindowMs = input.freshnessWindowMs ?? DEFAULT_QUOTA_FRESHNESS_MS
  const observed = input.observedAt ? Date.parse(input.observedAt) : Number.NaN

  if (
    !Number.isFinite(observed) ||
    observed > now ||
    now - observed > freshnessWindowMs ||
    input.windows.length === 0
  ) {
    return buildQuotaResult(input.route, 'recheck_required', 'probe_provider', null, null)
  }

  let applicableCount = 0
  let uncertain = false
  let latestExhaustedResetMs: number | null = null
  let hasExhaustedWithoutReset = false

  for (const window of input.windows) {
    if (!Number.isFinite(window.used) || window.used < 0 || window.used > 1) {
      return buildQuotaResult(input.route, 'recheck_required', 'probe_provider', null, null)
    }
    if (window.meter && PAID_METERS.has(window.meter)) {
      uncertain = true
      continue
    }
    const scopeMatch = windowAppliesToTarget(window, input.targetModelScope)
    if (scopeMatch === 'irrelevant') continue
    if (scopeMatch === 'unknown') {
      if (window.used >= 1) uncertain = true
      continue
    }

    applicableCount += 1
    if (window.used >= 1) {
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
      if (Number.isFinite(resetMs) && observed < resetMs && resetMs <= now) {
        uncertain = true
      } else if (Number.isFinite(resetMs) && resetMs > now) {
        latestExhaustedResetMs =
          latestExhaustedResetMs === null ? resetMs : Math.max(latestExhaustedResetMs, resetMs)
      } else {
        hasExhaustedWithoutReset = true
      }
    }
  }

  if (latestExhaustedResetMs !== null || hasExhaustedWithoutReset) {
    const earliestResumeAt =
      latestExhaustedResetMs !== null ? new Date(latestExhaustedResetMs).toISOString() : null
    const retryAfterMs =
      latestExhaustedResetMs !== null ? Math.max(0, latestExhaustedResetMs - now) : null
    return buildQuotaResult(input.route, 'exhausted', 'wait_for_reset', earliestResumeAt, retryAfterMs)
  }

  if (uncertain || applicableCount === 0) {
    return buildQuotaResult(input.route, 'recheck_required', 'probe_provider', null, null)
  }

  return buildQuotaResult(input.route, 'available', 'proceed', null, null)
}

/**
 * Computes bounded rate-limit backoff for any of the 5 subscription routes,
 * honoring upstream `Retry-After` when present and forbidding silent paid or
 * cross-Agent fallback.
 */
export function computeSubscriptionRateLimitBackoff(
  input: SubscriptionRateLimitInput,
): SubscriptionRateLimitDecision {
  const baseMs = Math.max(100, input.baseBackoffMs ?? DEFAULT_BACKOFF_BASE_MS)
  const maxMs = Math.max(baseMs, input.maxBackoffMs ?? DEFAULT_BACKOFF_MAX_MS)

  if (
    typeof input.retryAfterSeconds === 'number' &&
    Number.isFinite(input.retryAfterSeconds) &&
    input.retryAfterSeconds > 0
  ) {
    return {
      route: input.route,
      backoffMs: Math.min(maxMs, Math.ceil(input.retryAfterSeconds * 1_000)),
      source: 'provider_retry_after',
      allowSilentPaidFallback: false,
      allowCrossAgentFallback: false,
    }
  }

  const safeAttempt = Math.max(0, Math.min(10, Math.trunc(input.attempt)))
  const backoffMs = Math.min(maxMs, baseMs * 2 ** safeAttempt)
  return {
    route: input.route,
    backoffMs,
    source: 'exponential_backoff',
    allowSilentPaidFallback: false,
    allowCrossAgentFallback: false,
  }
}
