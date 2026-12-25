import type {
  MikkaErrorActionKind,
  MikkaErrorCategory,
  MikkaErrorCode,
  MikkaErrorContract,
  MikkaErrorHttpStatus,
  MikkaErrorPrimaryAction,
} from './error-contract'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const SAFE_RELATIVE_TARGET_RE = /^\/[a-z0-9/_-]{0,120}(?:\?[a-z0-9_=&-]{1,160})?$/i
const SAFE_SOURCE_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/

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

interface CodeConstraint {
  readonly category: MikkaErrorCategory
  readonly statuses: readonly MikkaErrorHttpStatus[]
  readonly actions: readonly MikkaErrorActionKind[]
  readonly retryable?: boolean
}

const CODE_CONSTRAINTS: Record<MikkaErrorCode, CodeConstraint> = {
  QUOTA_EXHAUSTED: {
    category: 'quota',
    statuses: [429, 403],
    actions: ['switch_model', 'add_credits', 'open_billing', 'upgrade_plan', 'connect_subscription', 'none'],
  },
  CREDITS_EXHAUSTED: {
    category: 'quota',
    statuses: [429, 403],
    actions: ['add_credits', 'open_billing', 'upgrade_plan', 'switch_model', 'connect_subscription'],
    retryable: false,
  },
  USAGE_BUDGET_EXHAUSTED: {
    category: 'quota',
    statuses: [403, 429],
    actions: ['open_billing', 'upgrade_plan', 'none'],
    retryable: false,
  },
  RATE_LIMITED: {
    category: 'rate_limit',
    statuses: [429],
    actions: ['retry', 'upgrade_plan', 'switch_model'],
    retryable: true,
  },
  MODEL_UNAVAILABLE: {
    category: 'model',
    statuses: [400, 404, 503],
    actions: ['switch_model', 'connect_subscription', 'retry'],
  },
  CONTEXT_WINDOW_EXCEEDED: {
    category: 'model',
    statuses: [413, 400],
    actions: ['switch_model', 'none'],
    retryable: false,
  },
  SUBSCRIPTION_EXPIRED: {
    category: 'auth',
    statuses: [401],
    actions: ['connect_subscription'],
    retryable: false,
  },
  SUBSCRIPTION_REFUSED: {
    category: 'permission',
    statuses: [403],
    actions: ['switch_model', 'connect_subscription', 'none'],
    retryable: false,
  },
  AUTH_REQUIRED: {
    category: 'auth',
    statuses: [401],
    actions: ['sign_in'],
    retryable: false,
  },
  SIGNUP_VERIFICATION_UNAVAILABLE: {
    category: 'upstream',
    statuses: [503],
    actions: ['retry'],
    retryable: true,
  },
  SIGNUP_VERIFICATION_FAILED: {
    category: 'validation',
    statuses: [400],
    actions: ['retry'],
    retryable: true,
  },
  AUTH_EMAIL_DELIVERY_UNAVAILABLE: {
    category: 'upstream',
    statuses: [503],
    actions: ['retry'],
    retryable: true,
  },
  WORKSPACE_ACCESS_DENIED: {
    category: 'permission',
    statuses: [403],
    actions: ['none', 'open_billing', 'sign_in'],
    retryable: false,
  },
  WORKSPACE_SUSPENDED: {
    category: 'permission',
    statuses: [403],
    actions: ['none', 'open_billing'],
    retryable: false,
  },
  RESOURCE_NOT_FOUND: {
    category: 'validation',
    statuses: [404],
    actions: ['none'],
    retryable: false,
  },
  RESOURCE_CONFLICT: {
    category: 'validation',
    statuses: [409],
    actions: ['none', 'retry', 'sign_in'],
  },
  MESSAGE_TOO_LONG: {
    category: 'validation',
    statuses: [413],
    actions: ['none'],
    retryable: false,
  },
  VALIDATION_ERROR: {
    category: 'validation',
    statuses: [400],
    actions: ['none', 'sign_in', 'retry'],
    retryable: false,
  },
  UPSTREAM_UNAVAILABLE: {
    category: 'upstream',
    statuses: [502, 503],
    actions: ['retry', 'connect_subscription', 'switch_model'],
  },
  RUN_EXECUTION_FAILED: {
    category: 'internal',
    statuses: [500],
    actions: ['retry', 'switch_model', 'none'],
  },
  INTERNAL_ERROR: {
    category: 'internal',
    statuses: [500],
    actions: ['none', 'retry'],
    retryable: false,
  },
}

/** Read an own data property without invoking getters or proxies. */
export function own(value: unknown, key: string): unknown {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    // boundary-fallback: untrusted Proxy objects may throw inside getOwnPropertyDescriptor traps
    return undefined
  }
}

export function safeString(value: unknown, max = 512): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined
}

export function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function safeBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function safeTarget(target: unknown): string | undefined {
  if (typeof target !== 'string') return undefined
  return SAFE_RELATIVE_TARGET_RE.test(target) ? target : undefined
}

export function settingsTarget(section: 'billing' | 'models', workspaceId?: string | null): string {
  const workspace =
    typeof workspaceId === 'string' && UUID_RE.test(workspaceId) ? workspaceId.toLowerCase() : null
  return `/settings?section=${section}${workspace ? `&workspace=${workspace}` : ''}`
}

function parseAbsoluteResetAt(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Codex RateLimitWindow uses Unix epoch seconds; JS timestamps use milliseconds.
    if (value >= 1_000_000_000 && value < 1_000_000_000_000) {
      return new Date(Math.trunc(value * 1000)).toISOString()
    }
    if (value >= 1_000_000_000_000 && value < 100_000_000_000_000) {
      return new Date(Math.trunc(value)).toISOString()
    }
    return null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length > 64 || !ISO_DATETIME_RE.test(trimmed)) return null
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

function parseRetryAfter(value: unknown, now = Date.now()): string | null {
  if (value === null || value === undefined) return null
  const base = Number.isFinite(now) ? now : Date.now()
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || value > 365 * 86_400) return null
    return new Date(base + Math.round(value * 1000)).toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 64) return null
    if (/^\d{1,8}$/.test(trimmed)) {
      const seconds = Number.parseInt(trimmed, 10)
      if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 365 * 86_400) return null
      return new Date(base + seconds * 1000).toISOString()
    }
    if (ISO_DATETIME_RE.test(trimmed)) {
      const ms = Date.parse(trimmed)
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null
    }
    // RFC 9110 IMF-fixdate (e.g. "Wed, 21 Oct 2026 07:28:00 GMT")
    if (/^[A-Za-z]{3},\s+\d{2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/.test(trimmed)) {
      const ms = Date.parse(trimmed)
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null
    }
  }
  return null
}

export function normalizeResetAtValue(
  value: unknown,
  options: { retryAfter?: unknown; now?: number } = {},
): string | null {
  const fromAbsolute = parseAbsoluteResetAt(value)
  if (fromAbsolute) return fromAbsolute
  const fromRetryAfter = parseRetryAfter(options.retryAfter, options.now)
  if (fromRetryAfter) return fromRetryAfter
  return null
}

export function makeAction<K extends MikkaErrorActionKind>(
  kind: K,
  target?: string,
): MikkaErrorPrimaryAction<K> {
  if (kind === 'none') return { kind: 'none' } as MikkaErrorPrimaryAction<K>
  const validated = safeTarget(target)
  return (validated ? { kind, target: validated } : { kind }) as MikkaErrorPrimaryAction<K>
}

export function withOptionalFields(
  contract: MikkaErrorContract,
  resetAt: string | null,
  knownSafeSourceCodes: ReadonlySet<string>,
  sourceCode?: string,
): MikkaErrorContract {
  const safeSource =
    sourceCode && knownSafeSourceCodes.has(sourceCode) ? sourceCode : undefined
  return {
    ...contract,
    ...(resetAt !== null ? { resetAt } : {}),
    ...(safeSource ? { sourceCode: safeSource } : {}),
  } as MikkaErrorContract
}

export interface ErrorContractSets {
  readonly codes: ReadonlySet<string>
  readonly categories: ReadonlySet<string>
  readonly httpStatuses: ReadonlySet<number>
  readonly actionKinds: ReadonlySet<string>
  readonly knownSafeSourceCodes: ReadonlySet<string>
}

export function validateMikkaErrorContract(
  value: unknown,
  sets: ErrorContractSets,
): value is MikkaErrorContract {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  let keys: (string | symbol)[]
  try {
    keys = Reflect.ownKeys(value)
  } catch {
    // boundary-fallback: untrusted Proxy ownKeys trap throws; fail closed as invalid contract
    return false
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !ALLOWED_CONTRACT_KEYS.has(key)) return false
  }
  const code = own(value, 'code')
  const category = own(value, 'category')
  const httpStatus = own(value, 'httpStatus')
  const retryable = own(value, 'retryable')
  const resetAt = own(value, 'resetAt')
  const primaryAction = own(value, 'primaryAction')
  const sourceCode = own(value, 'sourceCode')
  const requestId = own(value, 'requestId')
  const param = own(value, 'param')

  if (typeof code !== 'string' || !sets.codes.has(code)) return false
  const constraint = CODE_CONSTRAINTS[code as MikkaErrorCode]
  if (typeof category !== 'string' || !sets.categories.has(category)) return false
  if (constraint.category !== category) return false
  if (typeof httpStatus !== 'number' || !sets.httpStatuses.has(httpStatus)) return false
  if (!constraint.statuses.includes(httpStatus as MikkaErrorHttpStatus)) return false
  if (typeof retryable !== 'boolean') return false
  if (constraint.retryable !== undefined && retryable !== constraint.retryable) return false
  if (resetAt !== undefined && resetAt !== null) {
    if (typeof resetAt !== 'string' || !ISO_DATETIME_RE.test(resetAt) || !Number.isFinite(Date.parse(resetAt))) {
      return false
    }
  }
  if (sourceCode !== undefined) {
    if (typeof sourceCode !== 'string' || !SAFE_SOURCE_CODE_RE.test(sourceCode)) return false
    if (!sets.knownSafeSourceCodes.has(sourceCode)) return false
  }
  if (requestId !== undefined && (typeof requestId !== 'string' || !SAFE_REQUEST_ID_RE.test(requestId))) {
    return false
  }
  if (param !== undefined && (typeof param !== 'string' || !SAFE_PARAM_RE.test(param))) {
    return false
  }
  if (!primaryAction || typeof primaryAction !== 'object' || Array.isArray(primaryAction)) return false
  let actionKeys: (string | symbol)[]
  try {
    actionKeys = Reflect.ownKeys(primaryAction)
  } catch {
    // boundary-fallback: untrusted Proxy ownKeys trap on primaryAction throws; fail closed as invalid contract
    return false
  }
  for (const key of actionKeys) {
    if (key !== 'kind' && key !== 'target') return false
  }
  const kind = own(primaryAction, 'kind')
  const target = own(primaryAction, 'target')
  if (typeof kind !== 'string' || !sets.actionKinds.has(kind)) return false
  if (!constraint.actions.includes(kind as MikkaErrorActionKind)) return false
  if (kind === 'none' && target !== undefined) return false
  if (target !== undefined && (typeof target !== 'string' || !SAFE_RELATIVE_TARGET_RE.test(target))) return false
  return true
}
