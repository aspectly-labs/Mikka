import { ActionFailureError } from '@/lib/action-error'

/**
 * Canonical Bot ↔ Environment 1:1 rigid binding & Coordinator `environmentId = null`
 * guard (ADR 2026-12-06-1325, Mikka #4072).
 *
 * Wired directly into production Bot create (`lib/bot-create.ts`) and update
 * (`lib/bot-update.ts`) service layers.
 *
 * Invariants:
 * 1. A standard Bot must bind rigidly to a single non-null shared Environment
 *    on creation and may never clear (`null`) or switch (`envA -> envB`) once
 *    bound. Binding a legacy/backfill standard Bot (`null -> envA`) and
 *    idempotent re-saves (`envA -> envA`) remain allowed.
 * 2. A Coordinator Bot is workspace-global and must always have
 *    `environmentId = null`.
 */

export type BotEnvironmentBindingViolation =
  | 'coordinator_environment_must_be_null'
  | 'standard_bot_requires_environment'
  | 'bot_environment_immutable_once_bound'

export interface BotEnvironmentCreateCheckInput {
  readonly isCoordinator: boolean
  /** The explicit value passed by the caller (`undefined` when omitted). */
  readonly explicitEnvironmentId: string | null | undefined
  /** The final resolved Environment ID (after default fallback, if any). */
  readonly resolvedEnvironmentId: string | null
}

export type BotEnvironmentCreateCheckResult =
  | { readonly ok: true; readonly environmentId: string | null }
  | { readonly ok: false; readonly reason: BotEnvironmentBindingViolation }

export interface BotEnvironmentUpdateCheckInput {
  readonly isCoordinator: boolean
  readonly currentEnvironmentId: string | null
  /** `undefined` means the caller is not modifying `environmentId`. */
  readonly requestedEnvironmentId: string | null | undefined
}

export type BotEnvironmentUpdateCheckResult =
  | { readonly ok: true; readonly changed: boolean; readonly nextEnvironmentId: string | null }
  | { readonly ok: false; readonly reason: BotEnvironmentBindingViolation }

function normalizeEnvironmentId(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Pure policy evaluation for Bot creation Environment binding.
 */
export function evaluateBotEnvironmentCreateBinding(
  input: BotEnvironmentCreateCheckInput,
): BotEnvironmentCreateCheckResult {
  const explicit = normalizeEnvironmentId(input.explicitEnvironmentId)
  const resolved = normalizeEnvironmentId(input.resolvedEnvironmentId) ?? null

  if (input.isCoordinator) {
    if ((explicit !== undefined && explicit !== null) || resolved !== null) {
      return { ok: false, reason: 'coordinator_environment_must_be_null' }
    }
    return { ok: true, environmentId: null }
  }

  // Standard Bot: explicit `null` is forbidden, and resolved Environment must be non-null.
  if (explicit === null || resolved === null) {
    return { ok: false, reason: 'standard_bot_requires_environment' }
  }
  return { ok: true, environmentId: resolved }
}

/**
 * Pure policy evaluation for Bot update Environment binding.
 */
export function evaluateBotEnvironmentUpdateBinding(
  input: BotEnvironmentUpdateCheckInput,
): BotEnvironmentUpdateCheckResult {
  const current = normalizeEnvironmentId(input.currentEnvironmentId) ?? null
  const requested = normalizeEnvironmentId(input.requestedEnvironmentId)

  if (requested === undefined) {
    return { ok: true, changed: false, nextEnvironmentId: current }
  }

  if (input.isCoordinator) {
    if (requested !== null) {
      return { ok: false, reason: 'coordinator_environment_must_be_null' }
    }
    return { ok: true, changed: current !== null, nextEnvironmentId: null }
  }

  // Standard Bot cannot be detached from its Environment.
  if (requested === null) {
    return { ok: false, reason: 'standard_bot_requires_environment' }
  }

  // Rigid 1:1 binding: once bound to an Environment, switching to a different one is forbidden.
  if (current !== null && requested !== current) {
    return { ok: false, reason: 'bot_environment_immutable_once_bound' }
  }

  return {
    ok: true,
    changed: current !== requested,
    nextEnvironmentId: requested,
  }
}

/**
 * Asserts the Bot creation Environment binding invariant, throwing a closed
 * `ActionFailureError('botEnvironmentUnavailable')` with structured cause on violation.
 */
export function assertBotEnvironmentCreateBinding(
  input: BotEnvironmentCreateCheckInput,
): string | null {
  const result = evaluateBotEnvironmentCreateBinding(input)
  if (!result.ok) {
    throw new ActionFailureError('botEnvironmentUnavailable', undefined, undefined, {
      cause: new Error(result.reason),
    })
  }
  return result.environmentId
}

/**
 * Asserts the Bot update Environment binding invariant, throwing a closed
 * `ActionFailureError('botEnvironmentUnavailable')` with structured cause on violation.
 */
export function assertBotEnvironmentUpdateBinding(
  input: BotEnvironmentUpdateCheckInput,
): string | null {
  const result = evaluateBotEnvironmentUpdateBinding(input)
  if (!result.ok) {
    throw new ActionFailureError('botEnvironmentUnavailable', undefined, undefined, {
      cause: new Error(result.reason),
    })
  }
  return result.nextEnvironmentId
}
