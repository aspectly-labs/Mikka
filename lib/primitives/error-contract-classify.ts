import type {
  MikkaErrorCode,
  MikkaErrorContract,
  MikkaErrorContractOptions,
} from './error-contract'
import {
  type ErrorContractSets,
  makeAction,
  normalizeResetAtValue,
  own,
  safeBoolean,
  safeNumber,
  safeString,
  settingsTarget,
  withOptionalFields,
} from './error-contract-validation'

export interface ResolvedContext {
  personal?: boolean
  admin?: boolean
  subscribed?: boolean
  upgradeAvailable?: boolean
  workspaceId?: string | null
  resetAt: string | null
  status?: number
}

export function resolveContext(input: unknown, options: MikkaErrorContractOptions = {}): ResolvedContext {
  const personal = options.personal ?? safeBoolean(own(input, 'personal'))
  const admin = options.admin ?? safeBoolean(own(input, 'admin'))
  const subscribed = options.subscribed ?? safeBoolean(own(input, 'subscribed'))
  const upgradeAvailable = options.upgradeAvailable ?? safeBoolean(own(input, 'upgradeAvailable'))
  const workspaceId =
    options.workspaceId ?? safeString(own(input, 'workspaceId'), 64) ?? null

  const primaryWindow = own(input, 'primary')
  const secondaryWindow = own(input, 'secondary')
  const paused = own(input, 'paused')
  const rawReset =
    options.resetAt ??
    own(input, 'resetAt') ??
    own(input, 'resetsAt') ??
    own(input, 'quotaResetsAt') ??
    own(paused, 'resetsAt') ??
    own(primaryWindow, 'resetsAt') ??
    own(secondaryWindow, 'resetsAt')

  const rawRetryAfter =
    options.retryAfter ??
    own(input, 'retryAfter') ??
    own(input, 'retryAfterSeconds')

  const resetAt = normalizeResetAtValue(rawReset, {
    retryAfter: rawRetryAfter,
    now: options.now,
  })

  const status =
    options.status ??
    safeNumber(own(input, 'httpStatus')) ??
    safeNumber(own(input, 'statusCode')) ??
    safeNumber(own(input, 'status'))

  return { personal, admin, subscribed, upgradeAvailable, workspaceId, resetAt, status }
}

const STATIC_CANONICAL_CONTRACTS: Partial<Record<MikkaErrorCode, MikkaErrorContract>> = {
  AUTH_REQUIRED: { code: 'AUTH_REQUIRED', category: 'auth', httpStatus: 401, retryable: false, primaryAction: makeAction('sign_in', '/sign-in') },
  SIGNUP_VERIFICATION_UNAVAILABLE: { code: 'SIGNUP_VERIFICATION_UNAVAILABLE', category: 'upstream', httpStatus: 503, retryable: true, primaryAction: makeAction('retry') },
  SIGNUP_VERIFICATION_FAILED: { code: 'SIGNUP_VERIFICATION_FAILED', category: 'validation', httpStatus: 400, retryable: true, primaryAction: makeAction('retry') },
  AUTH_EMAIL_DELIVERY_UNAVAILABLE: { code: 'AUTH_EMAIL_DELIVERY_UNAVAILABLE', category: 'upstream', httpStatus: 503, retryable: true, primaryAction: makeAction('retry') },
  WORKSPACE_ACCESS_DENIED: { code: 'WORKSPACE_ACCESS_DENIED', category: 'permission', httpStatus: 403, retryable: false, primaryAction: makeAction('none') },
  WORKSPACE_SUSPENDED: { code: 'WORKSPACE_SUSPENDED', category: 'permission', httpStatus: 403, retryable: false, primaryAction: makeAction('none') },
  RESOURCE_NOT_FOUND: { code: 'RESOURCE_NOT_FOUND', category: 'validation', httpStatus: 404, retryable: false, primaryAction: makeAction('none') },
  RESOURCE_CONFLICT: { code: 'RESOURCE_CONFLICT', category: 'validation', httpStatus: 409, retryable: false, primaryAction: makeAction('none') },
  MESSAGE_TOO_LONG: { code: 'MESSAGE_TOO_LONG', category: 'validation', httpStatus: 413, retryable: false, primaryAction: makeAction('none') },
  VALIDATION_ERROR: { code: 'VALIDATION_ERROR', category: 'validation', httpStatus: 400, retryable: false, primaryAction: makeAction('none') },
  RUN_EXECUTION_FAILED: { code: 'RUN_EXECUTION_FAILED', category: 'internal', httpStatus: 500, retryable: true, primaryAction: makeAction('retry') },
  INTERNAL_ERROR: { code: 'INTERNAL_ERROR', category: 'internal', httpStatus: 500, retryable: false, primaryAction: makeAction('none') },
}

export function classifyCanonicalCode(
  code: MikkaErrorCode,
  ctx: ResolvedContext,
  knownSafeSourceCodes: ReadonlySet<string>,
  sourceCode?: string,
): MikkaErrorContract {
  const staticContract = STATIC_CANONICAL_CONTRACTS[code]
  if (staticContract) {
    return withOptionalFields(staticContract, null, knownSafeSourceCodes, sourceCode)
  }
  const billing = settingsTarget('billing', ctx.workspaceId)
  const models = settingsTarget('models', ctx.workspaceId)
  switch (code) {
    case 'QUOTA_EXHAUSTED': {
      const action = ctx.upgradeAvailable
        ? makeAction('upgrade_plan', billing)
        : ctx.personal === false
          ? makeAction('open_billing', billing)
          : makeAction('switch_model', models)
      return withOptionalFields(
        { code: 'QUOTA_EXHAUSTED', category: 'quota', httpStatus: ctx.status === 403 ? 403 : 429, retryable: false, primaryAction: action },
        ctx.resetAt,
        knownSafeSourceCodes,
        sourceCode,
      )
    }
    case 'CREDITS_EXHAUSTED': {
      const action = ctx.personal === false ? makeAction('open_billing', billing) : makeAction('add_credits', billing)
      return withOptionalFields(
        { code: 'CREDITS_EXHAUSTED', category: 'quota', httpStatus: ctx.status === 403 ? 403 : 429, retryable: false, primaryAction: action },
        ctx.resetAt,
        knownSafeSourceCodes,
        sourceCode,
      )
    }
    case 'USAGE_BUDGET_EXHAUSTED':
      return withOptionalFields(
        { code: 'USAGE_BUDGET_EXHAUSTED', category: 'quota', httpStatus: ctx.status === 429 ? 429 : 403, retryable: false, primaryAction: makeAction('open_billing', billing) },
        ctx.resetAt,
        knownSafeSourceCodes,
        sourceCode,
      )
    case 'RATE_LIMITED':
      return withOptionalFields(
        { code: 'RATE_LIMITED', category: 'rate_limit', httpStatus: 429, retryable: true, primaryAction: ctx.upgradeAvailable ? makeAction('upgrade_plan', billing) : makeAction('retry') },
        ctx.resetAt,
        knownSafeSourceCodes,
        sourceCode,
      )
    case 'MODEL_UNAVAILABLE': {
      const httpStatus: 400 | 404 | 503 = ctx.status === 404 ? 404 : ctx.status === 400 ? 400 : 503
      return withOptionalFields(
        { code: 'MODEL_UNAVAILABLE', category: 'model', httpStatus, retryable: false, primaryAction: makeAction('switch_model', models) },
        null,
        knownSafeSourceCodes,
        sourceCode,
      )
    }
    case 'CONTEXT_WINDOW_EXCEEDED':
      return withOptionalFields(
        { code: 'CONTEXT_WINDOW_EXCEEDED', category: 'model', httpStatus: ctx.status === 400 ? 400 : 413, retryable: false, primaryAction: makeAction('switch_model', models) },
        null,
        knownSafeSourceCodes,
        sourceCode,
      )
    case 'SUBSCRIPTION_EXPIRED':
      return withOptionalFields(
        { code: 'SUBSCRIPTION_EXPIRED', category: 'auth', httpStatus: 401, retryable: false, primaryAction: makeAction('connect_subscription', models) },
        null,
        knownSafeSourceCodes,
        sourceCode,
      )
    case 'SUBSCRIPTION_REFUSED':
      return withOptionalFields(
        { code: 'SUBSCRIPTION_REFUSED', category: 'permission', httpStatus: 403, retryable: false, primaryAction: makeAction('switch_model', models) },
        null,
        knownSafeSourceCodes,
        sourceCode,
      )
    case 'UPSTREAM_UNAVAILABLE':
      return withOptionalFields(
        { code: 'UPSTREAM_UNAVAILABLE', category: 'upstream', httpStatus: ctx.status === 502 ? 502 : 503, retryable: true, primaryAction: makeAction('retry') },
        ctx.resetAt,
        knownSafeSourceCodes,
        sourceCode,
      )
    default:
      return withOptionalFields(
        { code: 'INTERNAL_ERROR', category: 'internal', httpStatus: 500, retryable: false, primaryAction: makeAction('none') },
        null,
        knownSafeSourceCodes,
        sourceCode,
      )
  }
}

interface SimpleAliasMapping {
  readonly canonical: MikkaErrorCode
  readonly status?: number
}

const SIMPLE_ALIAS_GROUPS: ReadonlyArray<readonly [MikkaErrorCode, number | undefined, readonly string[]]> = [
  ['QUOTA_EXHAUSTED', undefined, ['quota_exhausted', 'quotaUsed', 'run_quota_exceeded', 'usageLimitReached', 'usage_limit_reached', 'usage_limit_exceeded', 'usageLimitExceeded']],
  ['CREDITS_EXHAUSTED', undefined, ['points_exhausted', 'free_allowance_used', 'verification_required', 'usageCreditsExhausted', 'cloud_quota_exhausted', 'cloud_machine_unfunded', 'insufficient_quota', 'quota_exceeded', 'payment_required', 'billing_not_active', 'billing_error']],
  ['USAGE_BUDGET_EXHAUSTED', undefined, ['usage_budget_exhausted', 'billing_hard_limit', 'billing_hard_limit_reached', 'sessionBudgetExceeded']],
  ['RATE_LIMITED', undefined, ['SIGNUP_RATE_LIMITED', 'signupRateLimited', 'signInRateLimited', 'subscription_rate_limited', 'rateLimited', 'run_rate_limited', 'cloud_rate_limited', 'dataExportRateLimited', 'rateLimitExceeded', 'rate_limit', 'rate_limit_error', 'rate_limit_exceeded', 'rate_limit_reached', 'too_many_requests', 'resource_exhausted', 'rate_limited']],
  ['MODEL_UNAVAILABLE', 404, ['modelNotFound', 'model_not_found']],
  ['MODEL_UNAVAILABLE', 400, ['executionModelUnknown', 'subscription_model_unavailable', 'modelRequired', 'modelRejected', 'provider_request_rejected', 'modelProviderMismatch', 'modelProviderPolicyConflict']],
  ['MODEL_UNAVAILABLE', 503, ['run_model_unavailable', 'threadModelUnavailable', 'runModelMissing', 'executionHarnessUnavailable', 'model_not_available', 'model_unavailable', 'model_deprecated', 'model_retired', 'subscription_model_not_reported', 'modelNotReported', 'modelRouteDenied', 'modelPolicyRevoked', 'modelRegionUnverified', 'modelPrincipalUnavailable', 'modelPolicyChanged', 'modelPolicyInvalid', 'modelTransportActive', 'modelProviderNotConfigured']],
  ['CONTEXT_WINDOW_EXCEEDED', undefined, ['contextWindowExceeded', 'run_context_length_exceeded', 'context_length_exceeded', 'context_window_exceeded', 'max_tokens_exceeded', 'prompt_too_long']],
  ['SUBSCRIPTION_EXPIRED', undefined, ['run_subscription_expired', 'reconnect_required', 'reconnect', 'disconnected', 'pending_auth', 'invalid_credential_bundle']],
  ['SUBSCRIPTION_REFUSED', undefined, ['binding_required', 'binding_mismatch', 'stale_binding', 'selectionChanged', 'provider_approval_required', 'isolation_required', 'provider_route_unavailable', 'runtimeUnavailable', 'provider_access_denied', 'accessDenied', 'subscription_local_runtime_unavailable', 'subscription_hosted_runtime_unavailable']],
  ['AUTH_REQUIRED', undefined, ['authRequired', 'SESSION_NOT_FRESH', 'unauthorized', 'authentication_error', 'authentication_failed', 'invalid_authentication', 'invalidCredentials', 'emailNotVerified', 'EMAIL_NOT_VERIFIED', 'INVALID_EMAIL_OR_PASSWORD', 'USER_EMAIL_NOT_FOUND', 'INVALID_PASSWORD', 'CREDENTIAL_ACCOUNT_NOT_FOUND', 'desktop_session_expired', 'desktop_session_changed', 'web_connection_session_expired', 'web_connection_sign_in_required', 'web_auth_session_expired', 'review_auth_required', 'map_auth_required', 'cloud_not_connected', 'cloud_server_revoked', 'model_gateway_token_invalid']],
  ['SIGNUP_VERIFICATION_UNAVAILABLE', undefined, ['turnstileUnavailable', 'turnstile_unavailable']],
  ['SIGNUP_VERIFICATION_FAILED', undefined, ['TURNSTILE_REQUIRED', 'TURNSTILE_INVALID', 'turnstileFailed', 'turnstile_failed']],
  ['AUTH_EMAIL_DELIVERY_UNAVAILABLE', undefined, ['emailUnavailable', 'emailDeliveryFailed', 'mail_delivery_unavailable']],
  ['WORKSPACE_SUSPENDED', undefined, ['workspaceMembershipSuspended']],
  ['WORKSPACE_ACCESS_DENIED', undefined, ['workspaceAccessDenied', 'run_access_denied', 'cloud_access_denied', 'cloud_scope_missing', 'INVALID_ORIGIN', 'permission_error', 'permission_denied', 'access_denied', 'forbidden', 'executionAccountUnavailable', 'memberOwnerOnly', 'scheduleAdminRequired', 'scheduleWorkspaceAccessDenied', 'teamIssueAccessDenied', 'web_auth_forbidden', 'interop_scope_required', 'model_gateway_protocol_mismatch', 'inferenceHookDenied', 'cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation', 'tooManyDenials']],
  ['RESOURCE_NOT_FOUND', undefined, ['workspaceNotFound', 'workspace_not_found', 'runNotFound', 'issueNotFound', 'botNotFound', 'agentNotFound', 'deviceNotFound', 'projectNotFound', 'teamNotFound', 'not_found', 'not_found_error', 'review_not_found', 'map_not_found', 'interop_not_found']],
  ['RESOURCE_CONFLICT', undefined, ['runAlreadyActive', 'runNotActive', 'threadWorking', 'issueStale', 'projectStale', 'submissionConflict', 'scheduleVersionConflict', 'activeTurnNotSteerable']],
  ['MESSAGE_TOO_LONG', undefined, ['messageTooLong', 'personalInstructionsTooLong', 'deviceNameTooLong', 'botNameTooLong', 'avatarTooLarge', 'terminal_input_too_large', 'map_too_large', 'map_source_too_large', 'model_gateway_body_too_large', 'request_too_large']],
  ['VALIDATION_ERROR', undefined, ['DISPOSABLE_EMAIL', 'disposableEmail', 'PASSWORD_TOO_SHORT', 'PASSWORD_TOO_LONG', 'password_length', 'passwordTooShort', 'passwordTooLong', 'passwordIncorrect', 'messageRequired', 'validationGeneric', 'badRequest', 'bad_request', 'invalid_request', 'invalid_request_error', 'run_invalid_request', 'runInvalid', 'cloud_invalid_request', 'interop_invalid_request', 'model_gateway_body_invalid']],
  ['UPSTREAM_UNAVAILABLE', 502, ['run_network_error', 'run_provider_error', 'httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts', 'connection_error', 'network_error', 'provider_error', 'api_error', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR']],
  ['UPSTREAM_UNAVAILABLE', 503, ['backend_unavailable', 'provider_temporarily_unavailable', 'quota_unknown', 'quotaChecking', 'retry', 'usage_concurrency_limit', 'usage_cost_unavailable', 'serverOverloaded', 'overloaded', 'overloaded_error', 'flexUnavailable', 'policyCapacityUnavailable', 'cloud_unavailable', 'run_timeout', 'run_mcp_unavailable', 'subscription_timeout', 'timeout', 'timeout_error', 'request_timeout', 'wake_failed', 'wake_start_unconfirmed', 'coordinatorUnavailable']],
  ['RUN_EXECUTION_FAILED', undefined, ['run_failed', 'wake_exhausted', 'model_tool_unavailable', 'subscription_generation_failed', 'provider_operation_failed', 'sandboxError', 'threadRollbackFailed']],
  ['INTERNAL_ERROR', undefined, ['internalServerError', 'internal_server_error', 'server_error']],
]

const SIMPLE_KNOWN_CODE_MAP = new Map<string, SimpleAliasMapping>()
for (const [canonical, status, aliases] of SIMPLE_ALIAS_GROUPS) {
  for (const alias of aliases) {
    SIMPLE_KNOWN_CODE_MAP.set(alias, status === undefined ? { canonical } : { canonical, status })
  }
}

function classifyDetailAwareCode(
  code: string,
  detail: string | undefined,
  ctx: ResolvedContext,
  knownSafeSourceCodes: ReadonlySet<string>,
  billing: string,
): MikkaErrorContract | null {
  if (code === 'governance_denied') {
    if (detail === 'seat_limit' || detail === 'feature_unavailable' || detail === 'template_limit') {
      return withOptionalFields(
        { code: 'QUOTA_EXHAUSTED', category: 'quota', httpStatus: 403, retryable: false, primaryAction: makeAction('upgrade_plan', billing) },
        ctx.resetAt,
        knownSafeSourceCodes,
        code,
      )
    }
    if (detail === 'not_found') return classifyCanonicalCode('RESOURCE_NOT_FOUND', ctx, knownSafeSourceCodes, code)
    if (detail === 'invalid_request') return classifyCanonicalCode('VALIDATION_ERROR', ctx, knownSafeSourceCodes, code)
    return classifyCanonicalCode('WORKSPACE_ACCESS_DENIED', ctx, knownSafeSourceCodes, code)
  }
  if (code === 'run_credentials_unavailable') {
    if (detail === 'quota_exhausted') return classifyCanonicalCode('QUOTA_EXHAUSTED', ctx, knownSafeSourceCodes, code)
    if (detail === 'credential_expired' || detail === 'credential_missing' || detail === 'native_credentials') {
      return classifyCanonicalCode('SUBSCRIPTION_EXPIRED', ctx, knownSafeSourceCodes, code)
    }
    return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', ctx, knownSafeSourceCodes, code)
  }
  if (code === 'interop_drive_unavailable') {
    return classifyCanonicalCode(detail === 'file_too_large' ? 'MESSAGE_TOO_LONG' : 'UPSTREAM_UNAVAILABLE', ctx, knownSafeSourceCodes, code)
  }
  return null
}

function classifyCustomKnownCode(
  code: string,
  detail: string | undefined,
  ctx: ResolvedContext,
  knownSafeSourceCodes: ReadonlySet<string>,
  billing: string,
  models: string,
): MikkaErrorContract | null {
  switch (code) {
    case 'workspace_owner_usage_limit_reached':
      return withOptionalFields({ code: 'QUOTA_EXHAUSTED', category: 'quota', httpStatus: 429, retryable: false, primaryAction: makeAction('open_billing', billing) }, ctx.resetAt, knownSafeSourceCodes, code)
    case 'workspace_member_usage_limit_reached':
      return withOptionalFields({ code: 'QUOTA_EXHAUSTED', category: 'quota', httpStatus: 429, retryable: false, primaryAction: makeAction('none') }, ctx.resetAt, knownSafeSourceCodes, code)
    case 'workspace_owner_credits_depleted':
    case 'workspace_member_credits_depleted':
      return withOptionalFields({ code: 'CREDITS_EXHAUSTED', category: 'quota', httpStatus: 429, retryable: false, primaryAction: makeAction('open_billing', billing) }, ctx.resetAt, knownSafeSourceCodes, code)
    case 'insufficient_balance':
    case 'credit_balance_too_low':
      return withOptionalFields({ code: 'CREDITS_EXHAUSTED', category: 'quota', httpStatus: 429, retryable: false, primaryAction: makeAction('switch_model', models) }, ctx.resetAt, knownSafeSourceCodes, code)
    case 'account_unavailable':
    case 'unavailable':
    case 'billing_unverified':
    case 'apiKeyNotFound':
    case 'run_api_key_invalid':
    case 'invalid_api_key':
      return withOptionalFields({ code: 'SUBSCRIPTION_REFUSED', category: 'permission', httpStatus: 403, retryable: false, primaryAction: makeAction('connect_subscription', models) }, null, knownSafeSourceCodes, code)
    case 'INVALID_TOKEN':
    case 'invalid_token':
      if (ctx.status === 401) return classifyCanonicalCode('AUTH_REQUIRED', ctx, knownSafeSourceCodes, code)
      return withOptionalFields(
        { code: 'VALIDATION_ERROR', category: 'validation', httpStatus: 400, retryable: false, primaryAction: detail === 'password_reset' ? makeAction('retry', '/forgot-password') : makeAction('none') },
        null,
        knownSafeSourceCodes,
        code,
      )
    case 'billing_authorization_revoked':
    case 'billing_scope_missing':
    case 'billing_owner_missing':
      return withOptionalFields({ code: 'WORKSPACE_ACCESS_DENIED', category: 'permission', httpStatus: 403, retryable: false, primaryAction: makeAction('open_billing', billing) }, null, knownSafeSourceCodes, code)
    case 'EMAIL_ALREADY_REGISTERED':
    case 'USER_ALREADY_EXISTS':
    case 'emailRegistered':
      return withOptionalFields({ code: 'RESOURCE_CONFLICT', category: 'validation', httpStatus: 409, retryable: false, primaryAction: makeAction('sign_in', '/sign-in') }, null, knownSafeSourceCodes, code)
    case 'usage_in_progress':
      return withOptionalFields({ code: 'RESOURCE_CONFLICT', category: 'validation', httpStatus: 409, retryable: true, primaryAction: makeAction('retry') }, null, knownSafeSourceCodes, code)
    case 'platform_paused':
      return withOptionalFields(
        { code: 'UPSTREAM_UNAVAILABLE', category: 'upstream', httpStatus: 503, retryable: false, primaryAction: ctx.subscribed ? makeAction('switch_model', models) : makeAction('connect_subscription', models) },
        ctx.resetAt,
        knownSafeSourceCodes,
        code,
      )
    default:
      return null
  }
}

export function classifyKnownCode(
  code: string,
  detail: string | undefined,
  ctx: ResolvedContext,
  sets: ErrorContractSets,
): MikkaErrorContract | null {
  if (sets.codes.has(code)) {
    return classifyCanonicalCode(code as MikkaErrorCode, ctx, sets.knownSafeSourceCodes, code)
  }
  const billing = settingsTarget('billing', ctx.workspaceId)
  const models = settingsTarget('models', ctx.workspaceId)
  const fromDetail = classifyDetailAwareCode(code, detail, ctx, sets.knownSafeSourceCodes, billing)
  if (fromDetail) return fromDetail
  const fromCustom = classifyCustomKnownCode(code, detail, ctx, sets.knownSafeSourceCodes, billing, models)
  if (fromCustom) return fromCustom
  const simple = SIMPLE_KNOWN_CODE_MAP.get(code)
  if (!simple) return null
  const nextCtx = simple.status !== undefined ? { ...ctx, status: simple.status } : ctx
  return classifyCanonicalCode(simple.canonical, nextCtx, sets.knownSafeSourceCodes, code)
}

export function classifyHttpStatus(
  status: number,
  ctx: ResolvedContext,
  knownSafeSourceCodes: ReadonlySet<string>,
  sourceCode?: string,
): MikkaErrorContract | null {
  switch (status) {
    case 400:
    case 422:
      return classifyCanonicalCode('VALIDATION_ERROR', ctx, knownSafeSourceCodes, sourceCode)
    case 401:
      return classifyCanonicalCode('AUTH_REQUIRED', ctx, knownSafeSourceCodes, sourceCode)
    case 402:
      return classifyCanonicalCode('CREDITS_EXHAUSTED', ctx, knownSafeSourceCodes, sourceCode)
    case 403:
      return classifyCanonicalCode('WORKSPACE_ACCESS_DENIED', ctx, knownSafeSourceCodes, sourceCode)
    case 404:
      return classifyCanonicalCode('RESOURCE_NOT_FOUND', ctx, knownSafeSourceCodes, sourceCode)
    case 408:
    case 504:
      return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', { ...ctx, status: 503 }, knownSafeSourceCodes, sourceCode)
    case 409:
      return classifyCanonicalCode('RESOURCE_CONFLICT', ctx, knownSafeSourceCodes, sourceCode)
    case 413:
      return classifyCanonicalCode('MESSAGE_TOO_LONG', ctx, knownSafeSourceCodes, sourceCode)
    case 429:
      return classifyCanonicalCode('RATE_LIMITED', ctx, knownSafeSourceCodes, sourceCode)
    case 502:
      return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', { ...ctx, status: 502 }, knownSafeSourceCodes, sourceCode)
    case 503:
      return classifyCanonicalCode('UPSTREAM_UNAVAILABLE', { ...ctx, status: 503 }, knownSafeSourceCodes, sourceCode)
    case 500:
      return classifyCanonicalCode('INTERNAL_ERROR', ctx, knownSafeSourceCodes, sourceCode)
    default:
      if (status >= 500 && status <= 599) {
        return classifyCanonicalCode('INTERNAL_ERROR', ctx, knownSafeSourceCodes, sourceCode)
      }
      return null
  }
}
