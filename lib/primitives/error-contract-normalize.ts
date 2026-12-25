import type {
  MikkaErrorContract,
  MikkaErrorContractOptions,
} from './error-contract'
import {
  classifyCanonicalCode,
  classifyHttpStatus,
  classifyKnownCode,
  resolveContext,
  type ResolvedContext,
} from './error-contract-classify'
import { parseRefusalString } from './error-contract-source-codes'
import {
  type ErrorContractSets,
  own,
  safeNumber,
  safeString,
  validateMikkaErrorContract,
} from './error-contract-validation'

const MAX_ENVELOPE_DEPTH = 6

function extractCodexErrorInfo(
  value: unknown,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  if (typeof value === 'string') {
    return classifyKnownCode(value, undefined, ctx, sets)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  for (const variant of [
    'httpConnectionFailed',
    'responseStreamConnectionFailed',
    'responseStreamDisconnected',
    'responseTooManyFailedAttempts',
    'activeTurnNotSteerable',
  ] as const) {
    const inner = own(value, variant)
    if (inner !== undefined) {
      const innerStatus = safeNumber(own(inner, 'httpStatusCode'))
      if (variant !== 'activeTurnNotSteerable' && innerStatus !== undefined) {
        const byStatus = classifyHttpStatus(innerStatus, { ...ctx, status: innerStatus }, sets.knownSafeSourceCodes, variant)
        if (byStatus) return byStatus
      }
      return classifyKnownCode(variant, undefined, { ...ctx, status: innerStatus ?? ctx.status }, sets)
    }
  }
  const type = safeString(own(value, 'type'), 80)
  if (type) return classifyKnownCode(type, undefined, ctx, sets)
  return null
}

function classifyRunFailureShape(
  input: unknown,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  if (own(input, 'schemaVersion') !== 1) return null
  const code = safeString(own(input, 'code'), 80)
  const detail = safeString(own(input, 'detail'), 80)
  const status = safeNumber(own(input, 'status')) ?? ctx.status
  const nextCtx = { ...ctx, status }
  if (code) {
    const byCode = classifyKnownCode(code, detail, nextCtx, sets)
    if (byCode) return byCode
  }
  const category = safeString(own(input, 'category'), 32)
  switch (category) {
    case 'subscription':
      return classifyCanonicalCode('SUBSCRIPTION_EXPIRED', nextCtx, sets.knownSafeSourceCodes)
    case 'api_key':
      return classifyKnownCode('run_api_key_invalid', undefined, nextCtx, sets)
    case 'quota':
      return classifyCanonicalCode('QUOTA_EXHAUSTED', nextCtx, sets.knownSafeSourceCodes)
    case 'rate_limit':
      return classifyCanonicalCode('RATE_LIMITED', nextCtx, sets.knownSafeSourceCodes)
    case 'invalid_request':
      return classifyCanonicalCode('VALIDATION_ERROR', nextCtx, sets.knownSafeSourceCodes)
    case 'access_denied':
      return classifyCanonicalCode('WORKSPACE_ACCESS_DENIED', nextCtx, sets.knownSafeSourceCodes)
    case 'model_unavailable':
      return classifyCanonicalCode('MODEL_UNAVAILABLE', nextCtx, sets.knownSafeSourceCodes)
    case 'context_length':
      return classifyCanonicalCode('CONTEXT_WINDOW_EXCEEDED', nextCtx, sets.knownSafeSourceCodes)
    case 'timeout':
    case 'network':
    case 'provider':
      return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', nextCtx, sets.knownSafeSourceCodes)
    case 'internal':
      return classifyCanonicalCode('RUN_EXECUTION_FAILED', nextCtx, sets.knownSafeSourceCodes)
    default:
      return null
  }
}

function classifyChatFailureShape(
  input: unknown,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  const kind = safeString(own(input, 'kind'), 32)
  if (!kind) return null
  if (kind === 'hosted' || kind === 'wake') {
    const code = safeString(own(input, 'code'), 64)
    return code ? classifyKnownCode(code, undefined, ctx, sets) : null
  }
  if (kind === 'subscription') {
    const notice = safeString(own(input, 'notice'), 64)
    return notice ? classifyKnownCode(notice, undefined, ctx, sets) : null
  }
  if (kind === 'failed') {
    const cloudCode = safeString(own(input, 'cloudCode'), 64)
    if (cloudCode) {
      const mapped = classifyKnownCode(cloudCode, undefined, ctx, sets)
      if (mapped) return mapped
    }
    const reason = safeString(own(input, 'reason'), 32)
    if (reason === 'balance') return classifyKnownCode('insufficient_balance', undefined, ctx, sets)
    if (reason === 'modelRequired') return classifyKnownCode('modelRequired', undefined, ctx, sets)
    if (reason === 'tools') return classifyKnownCode('model_tool_unavailable', undefined, ctx, sets)
    const details = own(input, 'failureDetails')
    if (details) {
      const fromDetails = classifyRunFailureShape(details, ctx, sets)
      if (fromDetails) return fromDetails
    }
    return classifyCanonicalCode('RUN_EXECUTION_FAILED', ctx, sets.knownSafeSourceCodes)
  }
  return null
}

function classifyAuthRecoveryShape(
  input: unknown,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  if (own(input, 'ok') !== false) return null
  const error = safeString(own(input, 'error'), 64)
  if (!error) return null
  switch (error) {
    case 'rate_limited':
      return classifyCanonicalCode('RATE_LIMITED', ctx, sets.knownSafeSourceCodes, 'rate_limited')
    case 'invalid_token':
      return classifyKnownCode('invalid_token', undefined, ctx, sets)
    case 'password_length':
      return classifyKnownCode('password_length', undefined, ctx, sets)
    case 'unavailable':
      return classifyCanonicalCode('AUTH_EMAIL_DELIVERY_UNAVAILABLE', ctx, sets.knownSafeSourceCodes, 'AUTH_EMAIL_DELIVERY_UNAVAILABLE')
    case 'turnstile_failed':
      return classifyCanonicalCode('SIGNUP_VERIFICATION_FAILED', ctx, sets.knownSafeSourceCodes, 'turnstile_failed')
    case 'turnstile_unavailable':
      return classifyCanonicalCode('SIGNUP_VERIFICATION_UNAVAILABLE', ctx, sets.knownSafeSourceCodes, 'turnstile_unavailable')
    case 'invalid_request':
      return classifyCanonicalCode('VALIDATION_ERROR', ctx, sets.knownSafeSourceCodes, 'invalid_request')
    case 'failed':
      return classifyCanonicalCode('INTERNAL_ERROR', ctx, sets.knownSafeSourceCodes)
    default:
      return null
  }
}

function classifyQuotaViewOrEventShape(
  input: unknown,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  const reason = safeString(own(input, 'reason'), 64)
  if (reason === 'quota_exhausted') {
    return classifyCanonicalCode('QUOTA_EXHAUSTED', ctx, sets.knownSafeSourceCodes, 'quota_exhausted')
  }
  const paused = own(input, 'paused')
  if (paused && typeof paused === 'object' && !Array.isArray(paused) && safeString(own(paused, 'runId'), 128)) {
    return classifyCanonicalCode('QUOTA_EXHAUSTED', ctx, sets.knownSafeSourceCodes, 'quota_exhausted')
  }
  const pausedThreadIds = own(input, 'pausedThreadIds')
  const provider = safeString(own(input, 'provider'), 32)
  if (Array.isArray(pausedThreadIds) && (provider === 'claude' || provider === 'codex')) {
    return classifyCanonicalCode('QUOTA_EXHAUSTED', ctx, sets.knownSafeSourceCodes, 'quota_exhausted')
  }
  const reachedType = safeString(own(input, 'rateLimitReachedType'), 64)
  if (reachedType) return classifyKnownCode(reachedType, undefined, ctx, sets)
  return null
}

function cloneValidContract(
  contract: MikkaErrorContract,
  resetAtOverride: string | null,
): MikkaErrorContract {
  const effectiveResetAt =
    contract.resetAt !== undefined && contract.resetAt !== null ? contract.resetAt : resetAtOverride
  const action =
    contract.primaryAction.kind === 'none'
      ? { kind: 'none' as const }
      : contract.primaryAction.target
        ? { kind: contract.primaryAction.kind, target: contract.primaryAction.target }
        : { kind: contract.primaryAction.kind }
  return {
    code: contract.code,
    category: contract.category,
    httpStatus: contract.httpStatus,
    retryable: contract.retryable,
    ...(effectiveResetAt !== null ? { resetAt: effectiveResetAt } : {}),
    primaryAction: action,
    ...(contract.sourceCode ? { sourceCode: contract.sourceCode } : {}),
  } as MikkaErrorContract
}

function classifyStructuredShapes(
  input: object,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  const fromChat = classifyChatFailureShape(input, ctx, sets)
  if (fromChat) return fromChat
  const fromRunFailure = classifyRunFailureShape(input, ctx, sets)
  if (fromRunFailure) return fromRunFailure
  const nestedDetails = own(input, 'failureDetails')
  if (nestedDetails) {
    const fromNestedDetails = classifyRunFailureShape(nestedDetails, ctx, sets)
    if (fromNestedDetails) return fromNestedDetails
  }
  const fromAuthRecovery = classifyAuthRecoveryShape(input, ctx, sets)
  if (fromAuthRecovery) return fromAuthRecovery
  const fromQuota = classifyQuotaViewOrEventShape(input, ctx, sets)
  if (fromQuota) return fromQuota
  const codexInfo = own(input, 'codexErrorInfo')
  if (codexInfo !== undefined) {
    const fromCodex = extractCodexErrorInfo(codexInfo, ctx, sets)
    if (fromCodex) return fromCodex
  }
  return extractCodexErrorInfo(input, ctx, sets)
}

function classifyDirectFields(
  input: object,
  ctx: ResolvedContext,
  options: MikkaErrorContractOptions,
  depth: number,
  seen: Set<object>,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  const detail = safeString(own(input, 'detail'), 64)
  const directCode =
    safeString(own(input, 'code'), 80) ??
    (typeof own(input, 'error') === 'string' ? safeString(own(input, 'error'), 80) : undefined)
  if (directCode) {
    const parsedDirect = parseRefusalString(directCode, sets.knownSafeSourceCodes)
    if (parsedDirect) {
      const mapped = classifyKnownCode(parsedDirect.code, detail ?? parsedDirect.detail, ctx, sets)
      if (mapped) return mapped
    }
  }
  const nestedError = own(input, 'error')
  if (nestedError && typeof nestedError === 'object' && !Array.isArray(nestedError)) {
    const fromNested = normalizeLegacyRefusalInternal(
      nestedError,
      { ...options, status: ctx.status, resetAt: ctx.resetAt ?? options.resetAt },
      depth + 1,
      seen,
      sets,
    )
    if (fromNested) return fromNested
  }
  const message = safeString(own(input, 'message'), 512)
  if (message) {
    const parsedMessage = parseRefusalString(message, sets.knownSafeSourceCodes)
    if (parsedMessage) {
      if (parsedMessage.isApiBalance) return classifyKnownCode('insufficient_balance', undefined, ctx, sets)
      const mapped = classifyKnownCode(parsedMessage.code, detail ?? parsedMessage.detail, ctx, sets)
      if (mapped) return mapped
    }
  }
  const state = safeString(own(input, 'state'), 64)
  if (state && state !== 'ready') {
    return classifyKnownCode(state, undefined, ctx, sets)
  }
  return null
}

export function normalizeLegacyRefusalInternal(
  input: unknown,
  options: MikkaErrorContractOptions,
  depth: number,
  seen: Set<object>,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  if (input === null || input === undefined || depth > MAX_ENVELOPE_DEPTH) return null
  const ctx = resolveContext(input, options)
  if (validateMikkaErrorContract(input, sets)) return cloneValidContract(input, ctx.resetAt)
  if (typeof input === 'string') {
    const parsed = parseRefusalString(input, sets.knownSafeSourceCodes)
    if (!parsed) return null
    if (parsed.isApiBalance) return classifyKnownCode('insufficient_balance', undefined, ctx, sets)
    return classifyKnownCode(parsed.code, parsed.detail, ctx, sets)
  }
  if (typeof input !== 'object' || Array.isArray(input) || seen.has(input)) return null
  seen.add(input)
  if (own(input, 'working') === true || own(input, 'ok') === true) return null

  const embedded = own(input, 'errorContract')
  if (validateMikkaErrorContract(embedded, sets)) return cloneValidContract(embedded, ctx.resetAt)

  const body = own(input, 'body')
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const bodyContract = own(body, 'errorContract')
    if (validateMikkaErrorContract(bodyContract, sets)) return cloneValidContract(bodyContract, ctx.resetAt)
    const fromBody = normalizeLegacyRefusalInternal(
      body,
      { ...options, status: ctx.status, resetAt: ctx.resetAt ?? options.resetAt },
      depth + 1,
      seen,
      sets,
    )
    if (fromBody) return fromBody
  }
  return classifyStructuredShapes(input, ctx, sets) ?? classifyDirectFields(input, ctx, options, depth, seen, sets)
}

export function convertToMikkaErrorContract(
  input: unknown,
  options: MikkaErrorContractOptions,
  sets: ErrorContractSets,
): MikkaErrorContract {
  const seen = new Set<object>()
  const recognized = normalizeLegacyRefusalInternal(input, options, 0, seen, sets)
  if (recognized) return recognized

  const ctx = resolveContext(input, options)
  let cursor: unknown = own(input, 'cause')
  for (let depth = 0; depth < 4 && cursor !== undefined && cursor !== null; depth++) {
    if (typeof cursor === 'object' && seen.has(cursor)) break
    const fromCause = normalizeLegacyRefusalInternal(
      cursor,
      { ...options, resetAt: ctx.resetAt ?? options.resetAt, status: ctx.status },
      depth + 1,
      seen,
      sets,
    )
    if (fromCause) return fromCause
    cursor = own(cursor, 'cause')
  }

  const protoName = input instanceof Error ? own(Object.getPrototypeOf(input), 'name') : undefined
  const errorName = safeString(own(input, 'name'), 80) ?? safeString(protoName, 80)
  if (errorName === 'AI_NoSuchModelError' || errorName === 'NoSuchModelError') {
    return classifyCanonicalCode('MODEL_UNAVAILABLE', { ...ctx, status: 404 }, sets.knownSafeSourceCodes)
  }
  if (errorName === 'RateLimitError') return classifyCanonicalCode('RATE_LIMITED', ctx, sets.knownSafeSourceCodes)
  if (errorName === 'AuthenticationError' || errorName === 'AI_LoadAPIKeyError') {
    return classifyCanonicalCode('AUTH_REQUIRED', ctx, sets.knownSafeSourceCodes)
  }
  if (errorName === 'PermissionDeniedError') {
    return classifyCanonicalCode('WORKSPACE_ACCESS_DENIED', ctx, sets.knownSafeSourceCodes)
  }
  if (errorName === 'NotFoundError') return classifyCanonicalCode('RESOURCE_NOT_FOUND', ctx, sets.knownSafeSourceCodes)
  if (errorName === 'BadRequestError' || errorName === 'ValidationError') {
    return classifyCanonicalCode('VALIDATION_ERROR', ctx, sets.knownSafeSourceCodes)
  }
  if (
    errorName === 'TimeoutError'
    || errorName === 'APIConnectionTimeoutError'
    || errorName === 'APIConnectionError'
    || errorName === 'NetworkError'
    || errorName === 'FetchError'
  ) {
    return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', { ...ctx, status: 502 }, sets.knownSafeSourceCodes)
  }
  if (ctx.status !== undefined) {
    const byStatus = classifyHttpStatus(ctx.status, ctx, sets.knownSafeSourceCodes)
    if (byStatus) return byStatus
  }
  return classifyCanonicalCode('INTERNAL_ERROR', ctx, sets.knownSafeSourceCodes)
}
