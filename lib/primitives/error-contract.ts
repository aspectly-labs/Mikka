/**
 * Canonical backend → frontend error & quota recovery contract.
 *
 * Aligns Mikka's error payloads with Codex / Claude Code's typed single-CTA
 * recovery standard: every error resolves to a closed machine code, category,
 * HTTP status, retryability flag, optional normalized ISO-8601 `resetAt`, and
 * strictly at most ONE typed `primaryAction` (never a multi-button wall).
 *
 * Security invariants:
 * - Zero raw stack traces, provider prose, URLs, emails, tokens, or unknown
 *   caller strings ever leak into any field of `MikkaErrorContract`.
 * - `primaryAction` is a single object (never an array); `actions` and
 *   `secondaryActions` are forbidden at both type and runtime boundaries.
 * - Pure TypeScript with no external runtime dependencies so Web, Desktop, iOS, Workers,
 *   and API routes share one authoritative primitive.
 */

import { safeErrorSummary } from './cleanup'
import { isResetTime, parseRefusalString, resetTime } from './error-input'

import {
  errorCatalog, httpErrorCode, isKnownSource, namedErrors, runFailureCodes, sourceRecovery,
  type CodeConstraint, type ErrorCode, type Recovery,
} from './error-catalog'

type Constraints = typeof errorCatalog
type ActionKind = Constraints[ErrorCode]['actions'][number]

/** Strictly one typed recovery CTA (or `'none'` when no action is appropriate). */
type MikkaErrorPrimaryAction<K extends ActionKind = ActionKind> =
  K extends 'none'
    ? { readonly kind: 'none'; readonly target?: undefined }
    : { readonly kind: K; readonly target?: string }

interface MikkaErrorContractBase {
  readonly resetAt?: string | null
  /**
   * Closed-set legacy/source machine code preserved for diagnostics or
   * localized copy routing. Never carries arbitrary strings, stack traces, or
   * provider prose.
   */
  readonly sourceCode?: string
  /** Optional sanitized correlation ID echoed from `X-Request-Id`. */
  readonly requestId?: string
  /** Optional safe parameter/field path for validation refusals. */
  readonly param?: string
  /** Forbidden by contract: Mikka errors expose strictly at most ONE CTA. */
  readonly actions?: never
  readonly secondaryActions?: never
}

export type MikkaErrorContract = {
  [Code in ErrorCode]: MikkaErrorContractBase & {
    readonly code: Code
    readonly category: Constraints[Code]['category']
    readonly httpStatus: Constraints[Code]['statuses'][number]
    readonly retryable: Constraints[Code] extends { retryable: boolean } ? Constraints[Code]['retryable'] : boolean
    readonly primaryAction: MikkaErrorPrimaryAction<Constraints[Code]['actions'][number]>
  }
}[ErrorCode]

export interface MikkaErrorContractOptions {
  /** Workspace context used to choose a single accurate billing/model CTA. */
  personal?: boolean
  subscribed?: boolean
  upgradeAvailable?: boolean
  workspaceId?: string | null
  /** Explicit reset timestamp (ISO string, Date, or epoch seconds/ms). */
  resetAt?: string | number | Date | null
  /** Explicit Retry-After value (seconds or HTTP-date) when `resetAt` is absent. */
  retryAfter?: string | number | null
  /** Explicit HTTP status hint when classifying generic/status-only errors. */
  status?: number
  /** Clock override for deterministic tests when converting `retryAfter` seconds. */
  now?: number
}

export interface MikkaErrorEnvelope {
  readonly errorContract: MikkaErrorContract
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_RELATIVE_TARGET_RE = /^\/[a-z0-9/_-]{0,120}(?:\?[a-z0-9_=&-]{1,160})?$/i
const SAFE_SOURCE_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/

const ALLOWED_CONTRACT_KEYS = new Set([
  'code',
  'category',
  'httpStatus',
  'retryable',
  'resetAt',
  'primaryAction',
  'sourceCode',
  'requestId',
  'param',
])
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/

const ACTION_KEYS = new Set(['kind', 'target'])

/** Read an own data property without invoking getters. */
function own(value: unknown, key: string): unknown {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch (error) {
    console.warn('[error-contract] own property inspection failed', safeErrorSummary(error))
    return undefined
  }
}

function safeString(value: unknown, max = 512): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function safeBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function hasOnlyFields(value: unknown, allowed: ReadonlySet<string>): value is object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    return Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.has(key))
  } catch (error) {
    console.warn('[error-contract] ownKeys inspection failed', safeErrorSummary(error))
    return false
  }
}

/** Validate and copy only wire fields. Request IDs and field paths belong to the emitting route. */
function readContract(value: unknown, defaultReset: string | null): MikkaErrorContract | null {
  const code = own(value, 'code')
  if (typeof code !== 'string' || !Object.hasOwn(errorCatalog, code)) return null
  if (!hasOnlyFields(value, ALLOWED_CONTRACT_KEYS)) return null
  const rule: CodeConstraint = errorCatalog[code as ErrorCode]
  const category = own(value, 'category')
  const httpStatus = own(value, 'httpStatus')
  const retryable = own(value, 'retryable')
  const resetAt = own(value, 'resetAt') ?? defaultReset
  const sourceCode = own(value, 'sourceCode')
  const requestId = own(value, 'requestId')
  const param = own(value, 'param')

  if (category !== rule.category) return null
  if (typeof httpStatus !== 'number' || !rule.statuses.includes(httpStatus)) return null
  if (typeof retryable !== 'boolean' || (rule.retryable !== undefined && retryable !== rule.retryable)) return null
  if (resetAt !== null && !isResetTime(resetAt)) return null
  if (sourceCode !== undefined && (typeof sourceCode !== 'string' || !SAFE_SOURCE_CODE_RE.test(sourceCode) || !isKnownSource(sourceCode))) return null
  if (requestId !== undefined && (typeof requestId !== 'string' || !SAFE_REQUEST_ID_RE.test(requestId))) return null
  if (param !== undefined && (typeof param !== 'string' || !SAFE_PARAM_RE.test(param))) return null

  const action = own(value, 'primaryAction')
  if (!hasOnlyFields(action, ACTION_KEYS)) return null
  const kind = own(action, 'kind')
  const target = own(action, 'target')
  if (typeof kind !== 'string' || !rule.actions.includes(kind)) return null
  if (target !== undefined && (kind === 'none' || typeof target !== 'string' || !SAFE_RELATIVE_TARGET_RE.test(target))) return null
  return {
    code, category, httpStatus, retryable,
    ...(resetAt !== null ? { resetAt } : {}),
    primaryAction: target ? { kind, target } : { kind },
    ...(sourceCode ? { sourceCode } : {}),
  } as MikkaErrorContract
}

/** Exact per-code status, category, retry and one-action constraints also apply to embedded contracts. */
export function isMikkaErrorContract(value: unknown): value is MikkaErrorContract {
  return readContract(value, null) !== null
}

/** Additively attach `errorContract` metadata to an existing payload without mutating it. */
export function attachErrorContract<T extends Record<string, unknown>>(
  payload: T,
  contract: MikkaErrorContract,
): T & MikkaErrorEnvelope {
  return { ...payload, errorContract: contract }
}

type Context = Omit<MikkaErrorContractOptions, 'resetAt' | 'retryAfter' | 'now'> & { resetAt: string | null }

function resolveContext(input: unknown, options: MikkaErrorContractOptions): Context {
  const absolute = options.resetAt ??
    own(input, 'resetAt') ??
    own(input, 'resetsAt') ??
    own(input, 'quotaResetsAt') ??
    own(own(input, 'paused'), 'resetsAt') ??
    own(own(input, 'primary'), 'resetsAt') ??
    own(own(input, 'secondary'), 'resetsAt')
  const retryAfter = options.retryAfter ?? own(input, 'retryAfter') ?? own(input, 'retryAfterSeconds')
  return {
    personal: options.personal ?? safeBoolean(own(input, 'personal')),
    subscribed: options.subscribed ?? safeBoolean(own(input, 'subscribed')),
    upgradeAvailable: options.upgradeAvailable ?? safeBoolean(own(input, 'upgradeAvailable')),
    workspaceId: options.workspaceId ?? safeString(own(input, 'workspaceId'), 64),
    resetAt: resetTime(absolute, retryAfter, options.now),
    status: options.status ??
      safeNumber(own(input, 'httpStatus')) ??
      safeNumber(own(input, 'statusCode')) ??
      safeNumber(own(input, 'status')),
  }
}

function settingsTarget(section: 'billing' | 'models', workspaceId?: string | null): string {
  const workspace =
    typeof workspaceId === 'string' && UUID_RE.test(workspaceId) ? workspaceId.toLowerCase() : null
  return `/settings?section=${section}${workspace ? `&workspace=${workspace}` : ''}`
}

function recoveryTarget(kind: string, ctx: Context): string | undefined {
  switch (kind) {
    case 'upgrade_plan':
    case 'open_billing':
    case 'add_credits':
      return settingsTarget('billing', ctx.workspaceId)
    case 'switch_model':
    case 'connect_subscription':
      return settingsTarget('models', ctx.workspaceId)
    case 'sign_in':
      return '/sign-in'
  }
}

/** Project every recovery through one canonical contract. Explicit source rules outrank ambient hints. */
function project(choice: Recovery, ctx: Context, sourceCode?: string): MikkaErrorContract {
  const { code } = choice
  const rule: CodeConstraint = errorCatalog[code]
  const { category, statuses, actions } = rule
  const httpStatus = choice.status ?? statuses.find(status => status === ctx.status) ?? statuses[0]
  const retryable = choice.retryable ?? rule.retryable ?? (code === 'UPSTREAM_UNAVAILABLE' || code === 'RUN_EXECUTION_FAILED')
  const resetAt = category === 'quota' || code === 'RATE_LIMITED' || code === 'UPSTREAM_UNAVAILABLE'
    ? ctx.resetAt
    : null

  let kind = actions[0]
  if (choice.action) {
    kind = choice.action
  } else if (ctx.upgradeAvailable && (code === 'QUOTA_EXHAUSTED' || code === 'RATE_LIMITED')) {
    kind = 'upgrade_plan'
  } else if (ctx.personal === false && (code === 'QUOTA_EXHAUSTED' || code === 'CREDITS_EXHAUSTED')) {
    kind = 'open_billing'
  }
  const target = choice.target ?? recoveryTarget(kind, ctx)
  return {
    code, category, httpStatus, retryable,
    primaryAction: target ? { kind, target } : { kind },
    ...(resetAt !== null ? { resetAt } : {}),
    ...(sourceCode && isKnownSource(sourceCode) ? { sourceCode } : {}),
  } as MikkaErrorContract
}

function fromSource(code: string | undefined, ctx: Context, detail?: string): MikkaErrorContract | null {
  const rule = code && sourceRecovery(code, ctx, detail)
  return rule ? project(rule, ctx, code) : null
}

function fromText(text: string | undefined, ctx: Context, detail?: string): MikkaErrorContract | null {
  const parsed = text && parseRefusalString(text)
  return parsed ? fromSource(parsed.code, ctx, detail ?? parsed.detail) : null
}

function codexFailure(value: unknown, ctx: Context): MikkaErrorContract | null {
  if (typeof value === 'string') return fromSource(value, ctx)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  // A tagged transport error with a known status carries the status's semantics.
  for (const variant of [
    'httpConnectionFailed',
    'responseStreamConnectionFailed',
    'responseStreamDisconnected',
    'responseTooManyFailedAttempts',
    'activeTurnNotSteerable',
  ]) {
    const inner = own(value, variant)
    if (inner === undefined) continue
    const status = safeNumber(own(inner, 'httpStatusCode'))
    const context = { ...ctx, status: status ?? ctx.status }
    const code = status !== undefined && variant !== 'activeTurnNotSteerable' && httpErrorCode(status)
    return code ? project({ code }, context, variant) : fromSource(variant, context)
  }
  return fromSource(safeString(own(value, 'type'), 80), ctx)
}

function runFailure(input: unknown, ctx: Context): MikkaErrorContract | null {
  if (own(input, 'schemaVersion') !== 1) return null
  const context = { ...ctx, status: safeNumber(own(input, 'status')) ?? ctx.status }
  const known = fromSource(safeString(own(input, 'code'), 80), context, safeString(own(input, 'detail'), 80))
  if (known) return known
  const category = safeString(own(input, 'category'), 32)
  if (category === 'api_key') return fromSource('run_api_key_invalid', context)
  const code = category && runFailureCodes.get(category)
  return code ? project({ code }, context) : null
}

function chatFailure(input: unknown, ctx: Context): MikkaErrorContract | null {
  const kind = own(input, 'kind')
  if (kind === 'hosted' || kind === 'wake') return fromSource(safeString(own(input, 'code'), 64), ctx)
  if (kind === 'subscription') return fromSource(safeString(own(input, 'notice'), 64), ctx)
  if (kind !== 'failed') return null
  const cloud = fromSource(safeString(own(input, 'cloudCode'), 64), ctx)
  if (cloud) return cloud
  switch (own(input, 'reason')) {
    case 'balance': return fromSource('insufficient_balance', ctx)
    case 'modelRequired': return fromSource('modelRequired', ctx)
    case 'tools': return fromSource('model_tool_unavailable', ctx)
    default: return runFailure(own(input, 'failureDetails'), ctx) ?? project({ code: 'RUN_EXECUTION_FAILED' }, ctx)
  }
}

function authRecovery(input: unknown, ctx: Context): MikkaErrorContract | null {
  if (own(input, 'ok') !== false) return null
  const error = own(input, 'error')
  switch (error) {
    case 'unavailable': return fromSource('AUTH_EMAIL_DELIVERY_UNAVAILABLE', ctx)
    case 'failed': return project({ code: 'INTERNAL_ERROR' }, ctx)
    case 'rate_limited':
    case 'invalid_token':
    case 'password_length':
    case 'turnstile_failed':
    case 'turnstile_unavailable':
    case 'invalid_request':
      return fromSource(error, ctx)
    default: return null
  }
}

function quotaFailure(input: unknown, ctx: Context): MikkaErrorContract | null {
  // Coordinator pause event, ThreadQuotaView, UsageLimit, or Codex RateLimitSnapshot.
  const paused = own(input, 'paused')
  const provider = own(input, 'provider')
  if (own(input, 'reason') === 'quota_exhausted'
    || (paused && typeof paused === 'object' && !Array.isArray(paused) && safeString(own(paused, 'runId'), 128))
    || (Array.isArray(own(input, 'pausedThreadIds')) && (provider === 'claude' || provider === 'codex'))) {
    return fromSource('quota_exhausted', ctx)
  }
  return fromSource(safeString(own(input, 'rateLimitReachedType'), 64), ctx)
}

const MAX_ENVELOPE_DEPTH = 6

function resolve(
  input: unknown,
  options: MikkaErrorContractOptions,
  depth: number,
  seen: Set<object>,
): MikkaErrorContract | null {
  if (input === null || input === undefined || depth > MAX_ENVELOPE_DEPTH) return null
  const ctx = resolveContext(input, options)
  if (typeof input === 'string') return fromText(input, ctx)
  if (typeof input !== 'object' || Array.isArray(input)) return null

  const contract = readContract(input, ctx.resetAt)
  if (contract) return contract
  if (seen.has(input) || own(input, 'working') === true || own(input, 'ok') === true) return null
  seen.add(input)

  const embedded = readContract(own(input, 'errorContract'), ctx.resetAt)
  if (embedded) return embedded
  // Better Auth and HTTP wrappers propagate only the status and normalized time hints.
  function nested(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return resolve(value, { ...options, status: ctx.status, resetAt: ctx.resetAt ?? options.resetAt }, depth + 1, seen)
  }
  const body = own(input, 'body')
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const bodyError = readContract(own(body, 'errorContract'), ctx.resetAt) ?? nested(body)
    if (bodyError) return bodyError
  }

  // Preserve precedence when the same response also carries generic code or message fields.
  const tagged = chatFailure(input, ctx)
    ?? runFailure(input, ctx)
    ?? runFailure(own(input, 'failureDetails'), ctx)
    ?? authRecovery(input, ctx)
    ?? quotaFailure(input, ctx)
    ?? codexFailure(own(input, 'codexErrorInfo'), ctx)
    ?? codexFailure(input, ctx)
  if (tagged) return tagged
  const detail = safeString(own(input, 'detail'), 64)
  const error = own(input, 'error')
  const direct = safeString(own(input, 'code'), 80) ?? safeString(error, 80)
  return fromText(direct, ctx, detail)
    ?? nested(error)
    ?? fromText(safeString(own(input, 'message')), ctx, detail)
    ?? fromSource(safeString(own(input, 'state'), 64), ctx)
}

/**
 * Convert any Mikka error, legacy refusal, Codex protocol error, HTTP error
 * payload, or unknown thrown exception into a guaranteed-safe `MikkaErrorContract`.
 *
 * Never throws and never leaks raw stack traces, messages, or secrets.
 */
export function toMikkaErrorContract(
  input: unknown,
  options: MikkaErrorContractOptions = {},
): MikkaErrorContract {
  const seen = new Set<object>()
  const recognized = resolve(input, options, 0, seen)
  if (recognized) return recognized

  // Causes outrank the wrapper's class name and status. Share cycle and nesting limits.
  const ctx = resolveContext(input, options)
  let cursor = own(input, 'cause')
  for (let depth = 1; depth <= 4 && cursor != null; depth++) {
    if (typeof cursor === 'object' && seen.has(cursor)) break
    const cause = resolve(cursor, { ...options, status: ctx.status, resetAt: ctx.resetAt ?? options.resetAt }, depth, seen)
    if (cause) return cause
    cursor = own(cursor, 'cause')
  }

  const prototypeName = input instanceof Error ? own(Object.getPrototypeOf(input), 'name') : undefined
  const name = safeString(own(input, 'name'), 80) ?? safeString(prototypeName, 80)
  const named = name && namedErrors.get(name)
  if (named) return project(named, ctx)
  const code = ctx.status === undefined ? undefined : httpErrorCode(ctx.status)
  return project({ code: code ?? 'INTERNAL_ERROR' }, ctx)
}
