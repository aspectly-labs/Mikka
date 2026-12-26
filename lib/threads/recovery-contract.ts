import { createHash } from 'node:crypto'
import { z } from 'zod'
import { type UserWorkStatus } from '../user-work-status'

/**
 * Canonical Thread stall, recovery, and retry classification contract
 * (Mikka #4075 Slice 5 / B06 / #20).
 *
 * Unifies how infrastructure stalls, credential limits, provider outages,
 * checkpoint freshness failures, and human-gated pauses are classified and
 * recovered idempotently without repeating external side effects.
 */
export const THREAD_STALL_REASONS = [
  'lease_expired',
  'machine_unavailable',
  'provider_outage',
  'quota_exhausted',
  'checkpoint_stale',
  'human_pause_disconnected',
  'question_continuation_lost',
  'native_goal_disconnected',
  'agent_execution_error',
  'stop_requested',
  'tombstoned',
  'waiting_for_ci',
] as const

export type ThreadStallReason = (typeof THREAD_STALL_REASONS)[number]
export const threadStallReasonSchema = z.enum(THREAD_STALL_REASONS)

export const THREAD_RECOVERY_CATEGORIES = [
  'infrastructure',
  'credential',
  'human_gate',
  'application',
  'terminal',
  'healthy_wait',
] as const

export type ThreadRecoveryCategory = (typeof THREAD_RECOVERY_CATEGORIES)[number]

export interface ThreadRecoveryPolicy {
  readonly reason: ThreadStallReason
  readonly category: ThreadRecoveryCategory
  readonly autoRetryable: boolean
  readonly requiresHumanAction: boolean
  readonly preservesExistingSideEffects: boolean
  readonly maxAutoAttempts: number
  readonly userWorkStatusOnHold: UserWorkStatus
}

export const DEFAULT_MAX_THREAD_RECOVERY_ATTEMPTS = 3
export const RECOVERY_BACKOFF_BASE_MS = 5_000
export const RECOVERY_BACKOFF_MAX_MS = 300_000
export const THREAD_RECOVERY_KEY_PREFIX = 'thread_recovery:v1:'

function definePolicy(
  reason: ThreadStallReason,
  category: ThreadRecoveryCategory,
  autoRetryable: boolean,
  requiresHumanAction: boolean,
  maxAutoAttempts: number,
  userWorkStatusOnHold: UserWorkStatus,
): ThreadRecoveryPolicy {
  return Object.freeze({
    reason,
    category,
    autoRetryable,
    requiresHumanAction,
    preservesExistingSideEffects: true,
    maxAutoAttempts,
    userWorkStatusOnHold,
  })
}

export const THREAD_RECOVERY_POLICIES: Readonly<Record<ThreadStallReason, ThreadRecoveryPolicy>> = Object.freeze({
  lease_expired: definePolicy('lease_expired', 'infrastructure', true, false, DEFAULT_MAX_THREAD_RECOVERY_ATTEMPTS, 'blocked'),
  machine_unavailable: definePolicy('machine_unavailable', 'infrastructure', true, false, DEFAULT_MAX_THREAD_RECOVERY_ATTEMPTS, 'blocked'),
  provider_outage: definePolicy('provider_outage', 'infrastructure', true, false, DEFAULT_MAX_THREAD_RECOVERY_ATTEMPTS, 'blocked'),
  quota_exhausted: definePolicy('quota_exhausted', 'credential', true, false, 1, 'needs_you'),
  checkpoint_stale: definePolicy('checkpoint_stale', 'human_gate', false, true, 0, 'blocked'),
  human_pause_disconnected: definePolicy('human_pause_disconnected', 'human_gate', false, true, 0, 'needs_you'),
  question_continuation_lost: definePolicy('question_continuation_lost', 'human_gate', false, true, 0, 'needs_you'),
  native_goal_disconnected: definePolicy('native_goal_disconnected', 'human_gate', false, true, 0, 'blocked'),
  agent_execution_error: definePolicy('agent_execution_error', 'application', false, true, 0, 'blocked'),
  stop_requested: definePolicy('stop_requested', 'terminal', false, false, 0, 'done'),
  tombstoned: definePolicy('tombstoned', 'terminal', false, false, 0, 'archived'),
  waiting_for_ci: definePolicy('waiting_for_ci', 'healthy_wait', false, false, 0, 'waiting'),
})

const nonEmptyIdSchema = z.string().trim().min(1).max(200)

export const threadRecoveryInputSchema = z.object({
  threadId: nonEmptyIdSchema,
  runId: nonEmptyIdSchema,
  reason: threadStallReasonSchema,
  attempt: z.number().int().min(1).max(100),
  maxAttempts: z.number().int().min(1).max(10).optional(),
  nowMs: z.number().int().nonnegative(),
  leaseExpiresAtMs: z.number().int().nonnegative().nullable().optional(),
  stopRequestedAtMs: z.number().int().nonnegative().nullable().optional(),
  deletedAtMs: z.number().int().nonnegative().nullable().optional(),
  awaitingCi: z.boolean().optional(),
  checkpointStale: z.boolean().optional(),
  hasAvailableMachine: z.boolean().optional(),
  hasFallbackApiKey: z.boolean().optional(),
  hasFallbackModel: z.boolean().optional(),
  recoveryEpoch: nonEmptyIdSchema.nullable().optional(),
  existingRecoveryKey: z.string().trim().min(1).max(256).nullable().optional(),
}).strict()

export type ThreadRecoveryInput = z.input<typeof threadRecoveryInputSchema>

export type ThreadRecoveryDecision =
  | {
      readonly action: 'skip'
      readonly reason: 'tombstoned' | 'waiting_for_ci' | 'lease_still_active' | 'already_recovered'
      readonly autoRetry: false
      readonly userWorkStatus: UserWorkStatus
      readonly recoveryKey?: string
    }
  | {
      readonly action: 'mark_stopped'
      readonly reason: 'stop_requested'
      readonly autoRetry: false
      readonly userWorkStatus: 'done'
    }
  | {
      readonly action: 'retry_thread'
      readonly reason: 'lease_expired' | 'machine_unavailable'
      readonly autoRetry: true
      readonly nextAttempt: number
      readonly backoffMs: number
      readonly recoveryKey: string
      readonly preservesExistingSideEffects: true
      readonly userWorkStatus: 'waiting'
    }
  | {
      readonly action: 'switch_provider'
      readonly reason: 'provider_outage'
      readonly autoRetry: true
      readonly nextAttempt: number
      readonly backoffMs: number
      readonly recoveryKey: string
      readonly preservesExistingSideEffects: true
      readonly userWorkStatus: 'waiting'
    }
  | {
      readonly action: 'switch_credential'
      readonly reason: 'quota_exhausted'
      readonly autoRetry: true
      readonly nextAttempt: number
      readonly recoveryKey: string
      readonly preservesExistingSideEffects: true
      readonly userWorkStatus: 'waiting'
    }
  | {
      readonly action: 'pause_for_human'
      readonly reason: 'quota_exhausted'
      readonly autoRetry: false
      readonly userWorkStatus: 'needs_you'
    }
  | {
      readonly action: 'escalate_human'
      readonly reason: ThreadStallReason | 'attempts_exhausted' | 'no_machine_available' | 'invalid_input'
      readonly autoRetry: false
      readonly userWorkStatus: UserWorkStatus
    }

/** Look up the canonical recovery policy for a stall reason. */
export function getThreadRecoveryPolicy(reason: ThreadStallReason): ThreadRecoveryPolicy {
  return THREAD_RECOVERY_POLICIES[reason]
}

/**
 * Compute a deterministic, idempotent recovery key for a `(threadId, runId, reason, nextAttempt)`
 * transition so concurrent recovery sweeps never enqueue duplicate retries.
 */
export function buildThreadRecoveryKey(input: {
  threadId: string
  runId: string
  reason: ThreadStallReason
  nextAttempt: number
  recoveryEpoch?: string | null
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      input.threadId.trim(),
      input.runId.trim(),
      input.reason,
      input.nextAttempt,
      input.recoveryEpoch?.trim() ?? null,
    ]))
    .digest('hex')
  return `${THREAD_RECOVERY_KEY_PREFIX}${digest}`
}

/** Bounded exponential backoff (5s base, 2x per retry, 5m cap). */
export function computeRecoveryBackoffMs(nextAttempt: number): number {
  if (!Number.isFinite(nextAttempt) || nextAttempt <= 1) return RECOVERY_BACKOFF_BASE_MS
  const exponent = Math.min(Math.floor(nextAttempt) - 2, 10)
  return Math.min(RECOVERY_BACKOFF_BASE_MS * (2 ** exponent), RECOVERY_BACKOFF_MAX_MS)
}

/**
 * Evaluate the canonical, idempotent recovery action for a stalled or
 * disconnected Thread. Fails closed on invalid input, active leases,
 * duplicate recovery keys, stale checkpoints, and side-effect-unsafe errors.
 */
export function evaluateThreadRecovery(raw: unknown): ThreadRecoveryDecision {
  const parsed = threadRecoveryInputSchema.safeParse(raw)
  if (!parsed.success) {
    return { action: 'escalate_human', reason: 'invalid_input', autoRetry: false, userWorkStatus: 'blocked' }
  }

  const input = parsed.data
  if (input.deletedAtMs != null || input.reason === 'tombstoned') {
    return { action: 'skip', reason: 'tombstoned', autoRetry: false, userWorkStatus: 'archived' }
  }

  if (input.stopRequestedAtMs != null || input.reason === 'stop_requested') {
    return { action: 'mark_stopped', reason: 'stop_requested', autoRetry: false, userWorkStatus: 'done' }
  }

  if (input.awaitingCi === true || input.reason === 'waiting_for_ci') {
    return { action: 'skip', reason: 'waiting_for_ci', autoRetry: false, userWorkStatus: 'waiting' }
  }

  if (input.leaseExpiresAtMs != null && input.leaseExpiresAtMs > input.nowMs) {
    return { action: 'skip', reason: 'lease_still_active', autoRetry: false, userWorkStatus: 'working' }
  }

  const policy = THREAD_RECOVERY_POLICIES[input.reason]
  if (!policy.autoRetryable) {
    return {
      action: 'escalate_human',
      reason: input.reason,
      autoRetry: false,
      userWorkStatus: policy.userWorkStatusOnHold,
    }
  }

  const nextAttempt = input.attempt + 1
  const recoveryKey = buildThreadRecoveryKey({
    threadId: input.threadId,
    runId: input.runId,
    reason: input.reason,
    nextAttempt,
    recoveryEpoch: input.recoveryEpoch ?? null,
  })

  if (input.existingRecoveryKey && input.existingRecoveryKey === recoveryKey) {
    return {
      action: 'skip',
      reason: 'already_recovered',
      autoRetry: false,
      userWorkStatus: 'waiting',
      recoveryKey,
    }
  }

  if (input.reason === 'quota_exhausted') {
    if (input.hasFallbackApiKey === true) {
      return {
        action: 'switch_credential',
        reason: 'quota_exhausted',
        autoRetry: true,
        nextAttempt,
        recoveryKey,
        preservesExistingSideEffects: true,
        userWorkStatus: 'waiting',
      }
    }
    return { action: 'pause_for_human', reason: 'quota_exhausted', autoRetry: false, userWorkStatus: 'needs_you' }
  }

  const maxAttempts = input.maxAttempts ?? policy.maxAutoAttempts
  if (input.attempt >= maxAttempts) {
    return { action: 'escalate_human', reason: 'attempts_exhausted', autoRetry: false, userWorkStatus: 'blocked' }
  }

  if (input.reason === 'provider_outage') {
    if (input.hasFallbackModel === true) {
      return {
        action: 'switch_provider',
        reason: 'provider_outage',
        autoRetry: true,
        nextAttempt,
        backoffMs: computeRecoveryBackoffMs(nextAttempt),
        recoveryKey,
        preservesExistingSideEffects: true,
        userWorkStatus: 'waiting',
      }
    }
    return { action: 'escalate_human', reason: 'provider_outage', autoRetry: false, userWorkStatus: 'blocked' }
  }

  if (input.checkpointStale === true) {
    return { action: 'escalate_human', reason: 'checkpoint_stale', autoRetry: false, userWorkStatus: 'blocked' }
  }

  if (input.hasAvailableMachine === false) {
    return { action: 'escalate_human', reason: 'no_machine_available', autoRetry: false, userWorkStatus: 'blocked' }
  }

  return {
    action: 'retry_thread',
    reason: input.reason,
    autoRetry: true,
    nextAttempt,
    backoffMs: computeRecoveryBackoffMs(nextAttempt),
    recoveryKey,
    preservesExistingSideEffects: true,
    userWorkStatus: 'waiting',
  }
}
