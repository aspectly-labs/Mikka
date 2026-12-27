/** Parse presentation hints without consulting the runtime, storage or providers. */
import type { SubscriptionRefusalCode } from '@mikka/protocol/subscription'

/** Every subscription refusal code, grouped by what the person can do about it. */
const REFUSALS = {
  binding_required: 'selectionChanged', account_unavailable: 'unavailable', binding_mismatch: 'selectionChanged',
  stale_binding: 'selectionChanged', disconnected: 'reconnect', provider_approval_required: 'runtimeUnavailable',
  isolation_required: 'runtimeUnavailable', billing_unverified: 'unavailable',
  pending_auth: 'reconnect', reconnect_required: 'reconnect',
  quota_exhausted: 'quotaUsed',
  quota_unknown: 'quotaChecking', backend_unavailable: 'retry',
  subscription_rate_limited: 'rateLimited', provider_access_denied: 'accessDenied',
  provider_request_rejected: 'modelRejected', provider_temporarily_unavailable: 'retry',
  provider_route_unavailable: 'runtimeUnavailable', invalid_credential_bundle: 'reconnect',
  subscription_timeout: 'retry', provider_operation_failed: 'retry',
  subscription_generation_failed: 'retry',
  // A cloud computer's own CLI did not report the run's model (packages/daemon/src/subscription-hosted-runner.ts).
  subscription_model_not_reported: 'modelNotReported',
  // No usable model for the session — the person skipped or lost their model setup (lib/eve/runtime.ts).
  subscription_model_unavailable: 'modelRequired', executionModelUnknown: 'modelRequired',
} as const satisfies Record<SubscriptionRefusalCode, string> & Record<string, string>

export type SubscriptionRefusalNotice = (typeof REFUSALS)[keyof typeof REFUSALS]

// The code alone (with its detail, `code (detail)`), or ending a wrapped message; never a word inside an unrelated error.
const SUBSCRIPTION_REFUSAL = new RegExp(`^(?:[^]*: )?(${Object.keys(REFUSALS).join('|')})(?: \\([a-z][a-z0-9_]*\\))?$`)

/**
 * The notice for a turn the chosen subscription refused, or null. The code is
 * the whole failure message, or inside an older retried step's message
 * (`Step "…" failed after 3 retries: binding_required`).
 */
export function subscriptionRefusal(message: string | null | undefined): SubscriptionRefusalNotice | null {
  const match = message ? SUBSCRIPTION_REFUSAL.exec(message.trim()) : null
  return match ? REFUSALS[match[1] as keyof typeof REFUSALS] : null
}

// The model streaming boundary stores its closed refusal inside this SDK
// envelope. Presentation only: tool text and other workflow steps do not
// establish a cloud refusal, provider fallback or credential health.
export const CLOUD_STREAM_STEP = /^Step "step\/\/@ai-sdk\/workflow@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?\/\/doStreamStep" failed after \d+ retries:\s*/

// Balance and legacy error envelopes also accept historical SDK capitalization.
// Only the complete provider refusal qualifies. Never infer credential state.
const STREAM_STEP = new RegExp(CLOUD_STREAM_STEP.source, 'i')
const BALANCE = /^Insufficient Balance(?: \(request_id:\s*[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\))?$/i

const REF_SUFFIX_RE = /\s*·\s*ref\s+[A-Za-z0-9_-]{1,128}$/
const KNOWN_ERROR_PREFIX_RE =
  /^(?:Error|PaidResourceError|SubscriptionRefusal|CodedError|WorkspaceError|ActionFailureError|CloudServiceError|GovernanceError|ModelAdmissionError|RunFailureError|APIError):\s*/
const COORDINATOR_STEP_RE =
  /^Step "step\/\/\.\/workflows\/coordinator\/[A-Za-z0-9_./-]+" failed after \d+ retries:\s*/
const HOOK_FAILED_RE = /^Hook "[a-z][a-z0-9_.-]*" failed:\s*/
const CODE_WITH_DETAIL_RE = /^([A-Za-z][A-Za-z0-9_.:-]{0,63})(?: \(([a-z][a-z0-9_]{0,63})\))?$/

export function chatBalanceRefusal(error: string): boolean {
  return BALANCE.test(error.trim().replace(STREAM_STEP, ''))
}

/** Parse syntax only. The catalog must recognize the code before it can be used. */
export function parseRefusalString(raw: string) {
  const firstLine = raw.split('\n').find(part => part.trim())?.trim()
  if (!firstLine || firstLine.length > 512) return null
  const text = firstLine.replace(REF_SUFFIX_RE, '').trim().replace(STREAM_STEP, '')
  if (BALANCE.test(text)) return { code: 'insufficient_balance' }
  const stripped = text
    .replace(COORDINATOR_STEP_RE, '')
    .replace(HOOK_FAILED_RE, '')
    .replace(KNOWN_ERROR_PREFIX_RE, '')
    .trim()
  const match = CODE_WITH_DETAIL_RE.exec(stripped)
  return match ? { code: match[1], detail: match[2] } : null
}

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const HTTP_DATE_RE = /^[A-Za-z]{3},\s+\d{2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/

export function isResetTime(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATETIME_RE.test(value) && Number.isFinite(Date.parse(value))
}

// Date.toISOString() will otherwise emit expanded years outside the wire grammar.
function utc(milliseconds: number): string | null {
  const date = new Date(milliseconds)
  const year = date.getUTCFullYear()
  return year >= 0 && year <= 9999 ? date.toISOString() : null
}

function absoluteTime(value: unknown): string | null {
  if (value instanceof Date) return utc(Date.prototype.getTime.call(value))
  if (typeof value === 'number' && value >= 1_000_000_000 && value < 100_000_000_000_000) {
    // Codex RateLimitWindow uses Unix epoch seconds. JS timestamps use milliseconds.
    return utc(value < 1_000_000_000_000 ? value * 1000 : value)
  }
  if (typeof value !== 'string') return null
  const time = value.trim()
  return ISO_DATETIME_RE.test(time) ? utc(Date.parse(time)) : null
}

/** Prefer an absolute hint, falling back to bounded Retry-After seconds or an HTTP date. */
export function resetTime(value: unknown, retryAfter: unknown, now = Date.now()): string | null {
  const absolute = absoluteTime(value)
  if (absolute) return absolute
  if (typeof retryAfter === 'string') {
    const hint = retryAfter.trim()
    if (!hint || hint.length > 64) return null
    if (ISO_DATETIME_RE.test(hint) || HTTP_DATE_RE.test(hint)) return utc(Date.parse(hint))
    if (!/^\d{1,8}$/.test(hint)) return null
    retryAfter = Number(hint)
  }
  if (typeof retryAfter !== 'number' || retryAfter <= 0 || retryAfter > 365 * 86_400) return null
  const base = Number.isFinite(now) ? now : Date.now()
  return utc(base + Math.round(retryAfter * 1000))
}
