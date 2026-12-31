/** The catalog defines both the closed wire union and the source-specific recovery rules. */
export interface CodeConstraint {
  readonly category: string
  readonly statuses: readonly [number, ...number[]]
  readonly actions: readonly [string, ...string[]]
  readonly retryable?: boolean
  readonly sources?: readonly string[]
  readonly sourcesByStatus?: Partial<Record<number, readonly string[]>>
}

// The first status and action are the canonical defaults. Other entries
// admit explicit status hints and context-specific recovery actions.
export const errorCatalog = {
  QUOTA_EXHAUSTED: {
    category: 'quota',
    statuses: [429, 403],
    actions: ['switch_model', 'add_credits', 'open_billing', 'upgrade_plan', 'connect_subscription', 'none'],
    sources: [
      'quota_exhausted', 'quotaUsed', 'run_quota_exceeded', 'usageLimitReached', 'usage_limit_reached',
      'usage_limit_exceeded', 'usageLimitExceeded',
    ],
  },
  CREDITS_EXHAUSTED: {
    category: 'quota',
    statuses: [429, 403],
    actions: ['add_credits', 'open_billing', 'upgrade_plan', 'switch_model', 'connect_subscription'],
    retryable: false,
    sources: [
      'points_exhausted', 'free_allowance_used', 'usageCreditsExhausted',
      'cloud_quota_exhausted', 'cloud_machine_unfunded', 'insufficient_quota', 'quota_exceeded',
      'payment_required', 'billing_not_active', 'billing_error',
    ],
  },
  USAGE_BUDGET_EXHAUSTED: {
    category: 'quota',
    statuses: [403, 429],
    actions: ['open_billing', 'upgrade_plan', 'none'],
    retryable: false,
    sources: [
      'usage_budget_exhausted', 'billing_hard_limit', 'billing_hard_limit_reached', 'sessionBudgetExceeded',
    ],
  },
  RATE_LIMITED: {
    category: 'rate_limit',
    statuses: [429],
    actions: ['retry', 'upgrade_plan', 'switch_model'],
    retryable: true,
    sources: [
      'SIGNUP_RATE_LIMITED', 'signupRateLimited', 'signInRateLimited', 'subscription_rate_limited',
      'rateLimited', 'run_rate_limited', 'cloud_rate_limited', 'dataExportRateLimited', 'rateLimitExceeded',
      'rate_limit', 'rate_limit_error', 'rate_limit_exceeded', 'rate_limit_reached', 'too_many_requests',
      'resource_exhausted', 'rate_limited',
    ],
  },
  MODEL_UNAVAILABLE: {
    category: 'model',
    statuses: [503, 400, 404],
    actions: ['switch_model', 'connect_subscription', 'retry'],
    sourcesByStatus: {
      404: ['modelNotFound', 'model_not_found'],
      400: [
        'executionModelUnknown', 'subscription_model_unavailable', 'modelRequired', 'modelRejected',
        'provider_request_rejected', 'modelProviderMismatch', 'modelProviderPolicyConflict',
      ],
      503: [
        'run_model_unavailable', 'threadModelUnavailable', 'runModelMissing', 'executionHarnessUnavailable',
        'model_not_available', 'model_unavailable', 'model_deprecated', 'model_retired',
        'subscription_model_not_reported', 'modelNotReported', 'modelRouteDenied', 'modelPolicyRevoked',
        'modelRegionUnverified', 'modelPrincipalUnavailable', 'modelPolicyChanged', 'modelPolicyInvalid',
        'modelTransportActive', 'modelProviderNotConfigured',
      ],
    },
  },
  CONTEXT_WINDOW_EXCEEDED: {
    category: 'model',
    statuses: [413, 400],
    actions: ['switch_model', 'none'],
    retryable: false,
    sources: [
      'contextWindowExceeded', 'run_context_length_exceeded', 'context_length_exceeded',
      'context_window_exceeded', 'max_tokens_exceeded', 'prompt_too_long',
    ],
  },
  SUBSCRIPTION_EXPIRED: {
    category: 'auth',
    statuses: [401],
    actions: ['connect_subscription'],
    retryable: false,
    sources: [
      'run_subscription_expired', 'reconnect_required', 'reconnect', 'disconnected', 'pending_auth',
      'invalid_credential_bundle',
    ],
  },
  SUBSCRIPTION_REFUSED: {
    category: 'permission',
    statuses: [403],
    actions: ['switch_model', 'connect_subscription', 'none'],
    retryable: false,
    sources: [
      'binding_required', 'binding_mismatch', 'stale_binding', 'selectionChanged',
      'provider_approval_required', 'isolation_required', 'provider_route_unavailable',
      'runtimeUnavailable', 'provider_access_denied', 'accessDenied',
      'subscription_local_runtime_unavailable', 'subscription_hosted_runtime_unavailable',
    ],
  },
  AUTH_REQUIRED: {
    category: 'auth',
    statuses: [401],
    actions: ['sign_in'],
    retryable: false,
    sources: [
      'authRequired', 'SESSION_NOT_FRESH', 'unauthorized', 'authentication_error', 'authentication_failed',
      'invalid_authentication', 'invalidCredentials', 'emailNotVerified', 'EMAIL_NOT_VERIFIED',
      'INVALID_EMAIL_OR_PASSWORD', 'USER_EMAIL_NOT_FOUND', 'INVALID_PASSWORD',
      'CREDENTIAL_ACCOUNT_NOT_FOUND', 'desktop_session_expired', 'desktop_session_changed',
      'web_connection_session_expired', 'web_connection_sign_in_required', 'web_auth_session_expired',
      'review_auth_required', 'map_auth_required', 'cloud_not_connected', 'cloud_server_revoked',
      'model_gateway_token_invalid',
    ],
  },
  SIGNUP_VERIFICATION_UNAVAILABLE: {
    category: 'upstream',
    statuses: [503],
    actions: ['retry'],
    retryable: true,
    sources: ['turnstileUnavailable', 'turnstile_unavailable'],
  },
  SIGNUP_VERIFICATION_FAILED: {
    category: 'validation',
    statuses: [400],
    actions: ['retry'],
    retryable: true,
    sources: ['TURNSTILE_REQUIRED', 'TURNSTILE_INVALID', 'turnstileFailed', 'turnstile_failed'],
  },
  AUTH_EMAIL_DELIVERY_UNAVAILABLE: {
    category: 'upstream',
    statuses: [503],
    actions: ['retry'],
    retryable: true,
    sources: ['emailUnavailable', 'emailDeliveryFailed', 'mail_delivery_unavailable'],
  },
  WORKSPACE_ACCESS_DENIED: {
    category: 'permission',
    statuses: [403],
    actions: ['none', 'open_billing', 'sign_in'],
    retryable: false,
    sources: [
      'workspaceAccessDenied', 'run_access_denied', 'cloud_access_denied', 'cloud_scope_missing',
      'INVALID_ORIGIN', 'permission_error', 'permission_denied', 'access_denied', 'forbidden',
      'executionAccountUnavailable', 'memberOwnerOnly', 'scheduleAdminRequired',
      'scheduleWorkspaceAccessDenied', 'teamIssueAccessDenied', 'web_auth_forbidden',
      'interop_scope_required', 'model_gateway_protocol_mismatch', 'inferenceHookDenied', 'cyberPolicy',
      'bioPolicy', 'misalignmentPolicyViolation', 'tooManyDenials',
    ],
  },
  WORKSPACE_SUSPENDED: {
    category: 'permission',
    statuses: [403],
    actions: ['none', 'open_billing'],
    retryable: false,
    sources: ['workspaceMembershipSuspended'],
  },
  RESOURCE_NOT_FOUND: {
    category: 'validation',
    statuses: [404],
    actions: ['none'],
    retryable: false,
    sources: [
      'workspaceNotFound', 'workspace_not_found', 'runNotFound', 'issueNotFound', 'botNotFound',
      'agentNotFound', 'deviceNotFound', 'projectNotFound', 'teamNotFound', 'not_found', 'not_found_error',
      'review_not_found', 'map_not_found', 'interop_not_found',
    ],
  },
  RESOURCE_CONFLICT: {
    category: 'validation',
    statuses: [409],
    actions: ['none', 'retry', 'sign_in'],
    sources: [
      'runAlreadyActive', 'runNotActive', 'threadWorking', 'issueStale', 'projectStale',
      'submissionConflict', 'scheduleVersionConflict', 'activeTurnNotSteerable',
    ],
  },
  MESSAGE_TOO_LONG: {
    category: 'validation',
    statuses: [413],
    actions: ['none'],
    retryable: false,
    sources: [
      'messageTooLong', 'personalInstructionsTooLong', 'deviceNameTooLong', 'botNameTooLong',
      'avatarTooLarge', 'terminal_input_too_large', 'map_too_large', 'map_source_too_large',
      'model_gateway_body_too_large', 'request_too_large',
    ],
  },
  VALIDATION_ERROR: {
    category: 'validation',
    statuses: [400],
    actions: ['none', 'sign_in', 'retry'],
    retryable: false,
    sources: [
      'DISPOSABLE_EMAIL', 'disposableEmail', 'PASSWORD_TOO_SHORT', 'PASSWORD_TOO_LONG', 'password_length',
      'passwordTooShort', 'passwordTooLong', 'passwordIncorrect', 'messageRequired', 'validationGeneric',
      'badRequest', 'bad_request', 'invalid_request', 'invalid_request_error', 'run_invalid_request',
      'runInvalid', 'cloud_invalid_request', 'interop_invalid_request', 'model_gateway_body_invalid',
    ],
  },
  UPSTREAM_UNAVAILABLE: {
    category: 'upstream',
    statuses: [503, 502],
    actions: ['retry', 'connect_subscription', 'switch_model'],
    sourcesByStatus: {
      502: [
        'run_network_error', 'run_provider_error', 'httpConnectionFailed', 'responseStreamConnectionFailed',
        'responseStreamDisconnected', 'responseTooManyFailedAttempts', 'connection_error', 'network_error',
        'provider_error', 'api_error', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND',
        'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
        'ABORT_ERR',
      ],
      503: [
        'backend_unavailable', 'provider_temporarily_unavailable', 'quota_unknown', 'quotaChecking',
        'retry', 'usage_concurrency_limit', 'usage_cost_unavailable', 'serverOverloaded', 'overloaded',
        'overloaded_error', 'flexUnavailable', 'policyCapacityUnavailable', 'cloud_unavailable',
        'run_timeout', 'run_mcp_unavailable', 'subscription_timeout', 'timeout', 'timeout_error',
        'request_timeout', 'wake_failed', 'wake_start_unconfirmed', 'coordinatorUnavailable',
      ],
    },
  },
  RUN_EXECUTION_FAILED: {
    category: 'internal',
    statuses: [500],
    actions: ['retry', 'switch_model', 'none'],
    sources: [
      'run_failed', 'wake_exhausted', 'model_tool_unavailable', 'subscription_generation_failed',
      'provider_operation_failed', 'sandboxError', 'threadRollbackFailed',
    ],
  },
  INTERNAL_ERROR: {
    category: 'internal',
    statuses: [500],
    actions: ['none', 'retry'],
    retryable: false,
    sources: ['internalServerError', 'internal_server_error', 'server_error'],
  },
} as const satisfies Record<string, CodeConstraint>

type Catalog = typeof errorCatalog
export type ErrorCode = keyof Catalog
export type Recovery = {
  [Code in ErrorCode]: {
    code: Code
    status?: Catalog[Code]['statuses'][number]
    action?: Catalog[Code]['actions'][number]
    retryable?: Catalog[Code] extends { retryable: boolean } ? Catalog[Code]['retryable'] : boolean
    target?: Code extends 'VALIDATION_ERROR' ? '/forgot-password' : never
  }
}[ErrorCode]

interface SourceContext {
  status?: number
  subscribed?: boolean
}

type SourceRule = Recovery | ((ctx: SourceContext, detail?: string) => Recovery)
const sourceRules = new Map<string, SourceRule>()

function register(sources: readonly string[], rule: SourceRule) {
  for (const source of sources) sourceRules.set(source, rule)
}

// A registered alias can pin a status, overriding its caller's HTTP hint.
for (const code of Object.keys(errorCatalog) as ErrorCode[]) {
  const { sources, sourcesByStatus, statuses }: CodeConstraint = errorCatalog[code]
  register([code, ...sources ?? []], { code })
  for (const status of statuses) {
    const aliases = sourcesByStatus?.[status]
    // The status comes directly from this code's tuple.
    if (aliases) register(aliases, { code, status } as Recovery)
  }
}

// Bind exceptions to the same index that authorizes the diagnostic sourceCode.
// Only the dimensions that differ from the canonical entry are specified.
register(['workspace_owner_usage_limit_reached'], {
  code: 'QUOTA_EXHAUSTED', status: 429, action: 'open_billing',
})
register(['workspace_member_usage_limit_reached'], {
  code: 'QUOTA_EXHAUSTED', status: 429, action: 'none',
})
register(['workspace_owner_credits_depleted', 'workspace_member_credits_depleted'], {
  code: 'CREDITS_EXHAUSTED', status: 429, action: 'open_billing',
})
register(['insufficient_balance', 'credit_balance_too_low'], {
  code: 'CREDITS_EXHAUSTED', status: 429, action: 'switch_model',
})
register([
  'account_unavailable', 'unavailable', 'billing_unverified',
  'apiKeyNotFound', 'run_api_key_invalid', 'invalid_api_key',
], { code: 'SUBSCRIPTION_REFUSED', action: 'connect_subscription' })
register(['verification_required', 'billing_authorization_revoked', 'billing_scope_missing', 'billing_owner_missing'], {
  code: 'WORKSPACE_ACCESS_DENIED', action: 'open_billing',
})
register(['EMAIL_ALREADY_REGISTERED', 'USER_ALREADY_EXISTS', 'emailRegistered'], {
  code: 'RESOURCE_CONFLICT', action: 'sign_in',
})
register(['usage_in_progress'], { code: 'RESOURCE_CONFLICT', action: 'retry', retryable: true })
register(['platform_paused'], ctx => ({
  code: 'UPSTREAM_UNAVAILABLE',
  status: 503,
  retryable: false,
  action: ctx.subscribed ? 'switch_model' : 'connect_subscription',
}))
register(['governance_denied'], (_, detail) => {
  if (detail === 'seat_limit' || detail === 'feature_unavailable' || detail === 'template_limit') {
    return { code: 'QUOTA_EXHAUSTED', status: 403, action: 'upgrade_plan' }
  }
  if (detail === 'not_found') return { code: 'RESOURCE_NOT_FOUND' }
  if (detail === 'invalid_request') return { code: 'VALIDATION_ERROR' }
  return { code: 'WORKSPACE_ACCESS_DENIED' }
})
register(['run_credentials_unavailable'], (_, detail) => {
  if (detail === 'quota_exhausted') return { code: 'QUOTA_EXHAUSTED' }
  if (detail === 'credential_expired' || detail === 'credential_missing' || detail === 'native_credentials') {
    return { code: 'SUBSCRIPTION_EXPIRED' }
  }
  return { code: 'UPSTREAM_UNAVAILABLE' }
})
register(['interop_drive_unavailable'], (_, detail) => ({
  code: detail === 'file_too_large' ? 'MESSAGE_TOO_LONG' : 'UPSTREAM_UNAVAILABLE',
}))
register(['INVALID_TOKEN', 'invalid_token'], (ctx, detail) => {
  if (ctx.status === 401) return { code: 'AUTH_REQUIRED' }
  if (detail === 'password_reset') return { code: 'VALIDATION_ERROR', action: 'retry', target: '/forgot-password' }
  return { code: 'VALIDATION_ERROR' }
})

export function isKnownSource(code: string): boolean {
  return sourceRules.has(code)
}

export function sourceRecovery(code: string, ctx: SourceContext, detail?: string): Recovery | undefined {
  const rule = sourceRules.get(code)
  return typeof rule === 'function' ? rule(ctx, detail) : rule
}

const httpErrors = new Map<number, ErrorCode>([
  [400, 'VALIDATION_ERROR'],
  [401, 'AUTH_REQUIRED'],
  [402, 'CREDITS_EXHAUSTED'],
  [403, 'WORKSPACE_ACCESS_DENIED'],
  [404, 'RESOURCE_NOT_FOUND'],
  [408, 'UPSTREAM_UNAVAILABLE'],
  [409, 'RESOURCE_CONFLICT'],
  [413, 'MESSAGE_TOO_LONG'],
  [422, 'VALIDATION_ERROR'],
  [429, 'RATE_LIMITED'],
  [502, 'UPSTREAM_UNAVAILABLE'],
  [503, 'UPSTREAM_UNAVAILABLE'],
  [504, 'UPSTREAM_UNAVAILABLE'],
])

export function httpErrorCode(status: number): ErrorCode | undefined {
  return httpErrors.get(status) ?? (status >= 500 && status <= 599 ? 'INTERNAL_ERROR' : undefined)
}

export const namedErrors: ReadonlyMap<string, Recovery> = new Map<string, Recovery>([
  ['AI_NoSuchModelError', { code: 'MODEL_UNAVAILABLE', status: 404 }],
  ['NoSuchModelError', { code: 'MODEL_UNAVAILABLE', status: 404 }],
  ['RateLimitError', { code: 'RATE_LIMITED' }],
  ['AuthenticationError', { code: 'AUTH_REQUIRED' }],
  ['AI_LoadAPIKeyError', { code: 'AUTH_REQUIRED' }],
  ['PermissionDeniedError', { code: 'WORKSPACE_ACCESS_DENIED' }],
  ['NotFoundError', { code: 'RESOURCE_NOT_FOUND' }],
  ['BadRequestError', { code: 'VALIDATION_ERROR' }],
  ['ValidationError', { code: 'VALIDATION_ERROR' }],
  ['TimeoutError', { code: 'UPSTREAM_UNAVAILABLE', status: 502 }],
  ['APIConnectionTimeoutError', { code: 'UPSTREAM_UNAVAILABLE', status: 502 }],
  ['APIConnectionError', { code: 'UPSTREAM_UNAVAILABLE', status: 502 }],
  ['NetworkError', { code: 'UPSTREAM_UNAVAILABLE', status: 502 }],
  ['FetchError', { code: 'UPSTREAM_UNAVAILABLE', status: 502 }],
])

export const runFailureCodes: ReadonlyMap<string, ErrorCode> = new Map([
  ['subscription', 'SUBSCRIPTION_EXPIRED'],
  ['quota', 'QUOTA_EXHAUSTED'],
  ['rate_limit', 'RATE_LIMITED'],
  ['invalid_request', 'VALIDATION_ERROR'],
  ['access_denied', 'WORKSPACE_ACCESS_DENIED'],
  ['model_unavailable', 'MODEL_UNAVAILABLE'],
  ['context_length', 'CONTEXT_WINDOW_EXCEEDED'],
  ['timeout', 'UPSTREAM_UNAVAILABLE'],
  ['network', 'UPSTREAM_UNAVAILABLE'],
  ['provider', 'UPSTREAM_UNAVAILABLE'],
  ['internal', 'RUN_EXECUTION_FAILED'],
])
