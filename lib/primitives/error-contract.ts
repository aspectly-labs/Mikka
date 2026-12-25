/**
 * Canonical backend → frontend error & quota recovery contract.
 *
 * Aligns Mikka's error payloads with Codex / Claude Code's typed single-CTA
 * recovery standard: every error resolves to a closed machine code, category,
 * HTTP status, retryability flag, optional normalized ISO-8601 `resetAt`, and
 * strictly at most ONE typed `primaryAction` (never a multi-button wall).
 */

import {
  convertToMikkaErrorContract,
  normalizeLegacyRefusalInternal,
} from './error-contract-normalize'
import { buildKnownSafeSourceCodes } from './error-contract-source-codes'
import {
  type ErrorContractSets,
  normalizeResetAtValue,
  validateMikkaErrorContract,
} from './error-contract-validation'

export const MIKKA_ERROR_CODES = [
  'QUOTA_EXHAUSTED',
  'CREDITS_EXHAUSTED',
  'USAGE_BUDGET_EXHAUSTED',
  'RATE_LIMITED',
  'MODEL_UNAVAILABLE',
  'CONTEXT_WINDOW_EXCEEDED',
  'SUBSCRIPTION_EXPIRED',
  'SUBSCRIPTION_REFUSED',
  'AUTH_REQUIRED',
  'SIGNUP_VERIFICATION_UNAVAILABLE',
  'SIGNUP_VERIFICATION_FAILED',
  'AUTH_EMAIL_DELIVERY_UNAVAILABLE',
  'WORKSPACE_ACCESS_DENIED',
  'WORKSPACE_SUSPENDED',
  'RESOURCE_NOT_FOUND',
  'RESOURCE_CONFLICT',
  'MESSAGE_TOO_LONG',
  'VALIDATION_ERROR',
  'UPSTREAM_UNAVAILABLE',
  'RUN_EXECUTION_FAILED',
  'INTERNAL_ERROR',
] as const

export type MikkaErrorCode = (typeof MIKKA_ERROR_CODES)[number]

export const MIKKA_ERROR_CATEGORIES = [
  'quota',
  'rate_limit',
  'model',
  'auth',
  'permission',
  'validation',
  'upstream',
  'internal',
] as const

export type MikkaErrorCategory = (typeof MIKKA_ERROR_CATEGORIES)[number]

export const MIKKA_ERROR_HTTP_STATUSES = [
  400,
  401,
  403,
  404,
  409,
  413,
  429,
  500,
  502,
  503,
] as const

export type MikkaErrorHttpStatus = (typeof MIKKA_ERROR_HTTP_STATUSES)[number]

export const MIKKA_ERROR_ACTION_KINDS = [
  'none',
  'retry',
  'add_credits',
  'switch_model',
  'connect_subscription',
  'open_billing',
  'sign_in',
  'upgrade_plan',
] as const

export type MikkaErrorActionKind = (typeof MIKKA_ERROR_ACTION_KINDS)[number]

/** Strictly one typed recovery CTA (or `'none'` when no action is appropriate). */
export type MikkaErrorPrimaryAction<K extends MikkaErrorActionKind = MikkaErrorActionKind> =
  K extends 'none'
    ? { readonly kind: 'none'; readonly target?: undefined }
    : { readonly kind: K; readonly target?: string }

interface MikkaErrorContractBase {
  readonly code: MikkaErrorCode
  readonly category: MikkaErrorCategory
  readonly httpStatus: MikkaErrorHttpStatus
  readonly retryable: boolean
  readonly resetAt?: string | null
  readonly primaryAction: MikkaErrorPrimaryAction
  readonly sourceCode?: string
  readonly requestId?: string
  readonly param?: string
  readonly actions?: never
  readonly secondaryActions?: never
}

export type MikkaErrorContract =
  | (MikkaErrorContractBase & {
      readonly code: 'QUOTA_EXHAUSTED'
      readonly category: 'quota'
      readonly httpStatus: 429 | 403
      readonly retryable: boolean
      readonly primaryAction: MikkaErrorPrimaryAction<
        'switch_model' | 'add_credits' | 'open_billing' | 'upgrade_plan' | 'connect_subscription' | 'none'
      >
    })
  | (MikkaErrorContractBase & {
      readonly code: 'CREDITS_EXHAUSTED'
      readonly category: 'quota'
      readonly httpStatus: 429 | 403
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<
        'add_credits' | 'open_billing' | 'upgrade_plan' | 'switch_model' | 'connect_subscription'
      >
    })
  | (MikkaErrorContractBase & {
      readonly code: 'USAGE_BUDGET_EXHAUSTED'
      readonly category: 'quota'
      readonly httpStatus: 403 | 429
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'open_billing' | 'upgrade_plan' | 'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'RATE_LIMITED'
      readonly category: 'rate_limit'
      readonly httpStatus: 429
      readonly retryable: true
      readonly primaryAction: MikkaErrorPrimaryAction<'retry' | 'upgrade_plan' | 'switch_model'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'MODEL_UNAVAILABLE'
      readonly category: 'model'
      readonly httpStatus: 400 | 404 | 503
      readonly retryable: boolean
      readonly primaryAction: MikkaErrorPrimaryAction<'switch_model' | 'connect_subscription' | 'retry'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'CONTEXT_WINDOW_EXCEEDED'
      readonly category: 'model'
      readonly httpStatus: 413 | 400
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'switch_model' | 'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'SUBSCRIPTION_EXPIRED'
      readonly category: 'auth'
      readonly httpStatus: 401
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'connect_subscription'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'SUBSCRIPTION_REFUSED'
      readonly category: 'permission'
      readonly httpStatus: 403
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'switch_model' | 'connect_subscription' | 'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'AUTH_REQUIRED'
      readonly category: 'auth'
      readonly httpStatus: 401
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'sign_in'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'SIGNUP_VERIFICATION_UNAVAILABLE'
      readonly category: 'upstream'
      readonly httpStatus: 503
      readonly retryable: true
      readonly primaryAction: MikkaErrorPrimaryAction<'retry'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'SIGNUP_VERIFICATION_FAILED'
      readonly category: 'validation'
      readonly httpStatus: 400
      readonly retryable: true
      readonly primaryAction: MikkaErrorPrimaryAction<'retry'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'AUTH_EMAIL_DELIVERY_UNAVAILABLE'
      readonly category: 'upstream'
      readonly httpStatus: 503
      readonly retryable: true
      readonly primaryAction: MikkaErrorPrimaryAction<'retry'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'WORKSPACE_ACCESS_DENIED'
      readonly category: 'permission'
      readonly httpStatus: 403
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none' | 'open_billing' | 'sign_in'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'WORKSPACE_SUSPENDED'
      readonly category: 'permission'
      readonly httpStatus: 403
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none' | 'open_billing'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'RESOURCE_NOT_FOUND'
      readonly category: 'validation'
      readonly httpStatus: 404
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'RESOURCE_CONFLICT'
      readonly category: 'validation'
      readonly httpStatus: 409
      readonly retryable: boolean
      readonly primaryAction: MikkaErrorPrimaryAction<'none' | 'retry' | 'sign_in'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'MESSAGE_TOO_LONG'
      readonly category: 'validation'
      readonly httpStatus: 413
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'VALIDATION_ERROR'
      readonly category: 'validation'
      readonly httpStatus: 400
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none' | 'sign_in' | 'retry'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'UPSTREAM_UNAVAILABLE'
      readonly category: 'upstream'
      readonly httpStatus: 502 | 503
      readonly retryable: boolean
      readonly primaryAction: MikkaErrorPrimaryAction<'retry' | 'connect_subscription' | 'switch_model'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'RUN_EXECUTION_FAILED'
      readonly category: 'internal'
      readonly httpStatus: 500
      readonly retryable: boolean
      readonly primaryAction: MikkaErrorPrimaryAction<'retry' | 'switch_model' | 'none'>
    })
  | (MikkaErrorContractBase & {
      readonly code: 'INTERNAL_ERROR'
      readonly category: 'internal'
      readonly httpStatus: 500
      readonly retryable: false
      readonly primaryAction: MikkaErrorPrimaryAction<'none' | 'retry'>
    })

export interface MikkaErrorContractOptions {
  personal?: boolean
  admin?: boolean
  subscribed?: boolean
  upgradeAvailable?: boolean
  workspaceId?: string | null
  resetAt?: string | number | Date | null
  retryAfter?: string | number | null
  status?: number
  now?: number
}

export interface MikkaErrorEnvelope {
  readonly errorContract: MikkaErrorContract
}

const CONTRACT_SETS: ErrorContractSets = {
  codes: new Set<string>(MIKKA_ERROR_CODES),
  categories: new Set<string>(MIKKA_ERROR_CATEGORIES),
  httpStatuses: new Set<number>(MIKKA_ERROR_HTTP_STATUSES),
  actionKinds: new Set<string>(MIKKA_ERROR_ACTION_KINDS),
  knownSafeSourceCodes: buildKnownSafeSourceCodes(MIKKA_ERROR_CODES),
}

/**
 * Normalize a timestamp or Retry-After hint into a strict ISO-8601 UTC string.
 * Rejects arbitrary/untrusted strings so secrets or prose can never pass through.
 */
export function normalizeResetAt(
  value: unknown,
  options: { retryAfter?: unknown; now?: number } = {},
): string | null {
  return normalizeResetAtValue(value, options)
}

/**
 * Runtime contract guard: verifies closed enum values, exact category match,
 * strictly single `primaryAction`, valid ISO `resetAt` if present, and zero
 * extra/leaked properties.
 */
export function isMikkaErrorContract(value: unknown): value is MikkaErrorContract {
  return validateMikkaErrorContract(value, CONTRACT_SETS)
}

/** Additively attach `errorContract` metadata to an existing payload without mutating it. */
export function attachErrorContract<T extends Record<string, unknown>>(
  payload: T,
  contract: MikkaErrorContract,
): T & MikkaErrorEnvelope {
  return { ...payload, errorContract: contract }
}

/**
 * Normalize an existing Mikka or Codex refusal payload onto `MikkaErrorContract`.
 * Returns `null` when the input is not a recognized refusal.
 */
export function normalizeLegacyRefusal(
  input: unknown,
  options: MikkaErrorContractOptions = {},
): MikkaErrorContract | null {
  return normalizeLegacyRefusalInternal(input, options, 0, new Set(), CONTRACT_SETS)
}

/**
 * Convert any Mikka error, legacy refusal, Codex protocol error, HTTP error
 * payload, or unknown thrown exception into a guaranteed-safe `MikkaErrorContract`.
 */
export function toMikkaErrorContract(
  input: unknown,
  options: MikkaErrorContractOptions = {},
): MikkaErrorContract {
  return convertToMikkaErrorContract(input, options, CONTRACT_SETS)
}
