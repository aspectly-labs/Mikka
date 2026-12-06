import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * Canonical multi-entry event deduplication & recovery contract (Mikka #4075 / B06 / #20).
 *
 * Unifies idempotency key derivation, payload conflict detection, replay suppression,
 * and recovery-sweep coordination across all Thread entry surfaces:
 * - Interactive user entry: `web`, `desktop`, `api`
 * - External & automated entry: `webhook`, `automation`, `task_activity`, `github_pr_wake`, `run_message`
 *
 * Preserves Eve / Cloudflare native scheduling by preventing cron backstops from
 * duplicating work that is already leased, queued, or completed.
 */
export const EVENT_ENTRY_SURFACES = [
  'web',
  'desktop',
  'api',
  'webhook',
  'automation',
  'task_activity',
  'github_pr_wake',
  'run_message',
] as const

export type EventEntrySurface = (typeof EVENT_ENTRY_SURFACES)[number]
export const eventEntrySurfaceSchema = z.enum(EVENT_ENTRY_SURFACES)

export const EVENT_DEDUP_KEY_VERSION = 'v1'
export const EVENT_DEDUP_KEY_PREFIX = `event_dedup:${EVENT_DEDUP_KEY_VERSION}:`
export const MAX_DEDUP_SEGMENT_LENGTH = 200
export const MAX_DEDUP_KEY_LENGTH = 256

/**
 * Printable ASCII without whitespace or control characters; rejects NUL/CR/LF
 * header or delimiter injection.
 */
const SAFE_SEGMENT_RE = /^[\x21-\x7e]{1,200}$/
const SAFE_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

const safeSegmentSchema = z.string().trim().min(1).max(MAX_DEDUP_SEGMENT_LENGTH).regex(SAFE_SEGMENT_RE)
const safeProviderSchema = z.string().trim().toLowerCase().regex(SAFE_PROVIDER_RE)

/**
 * Interactive submissions (`web`, `desktop`, `api`) share the `submission` namespace
 * so a client retry across transports with the same `(userId, botId, threadId, idempotencyKey)`
 * converges on the exact same deduplication key.
 */
const interactiveSubmissionDescriptorSchema = z.object({
  surface: z.enum(['web', 'desktop', 'api']),
  userId: safeSegmentSchema,
  botId: safeSegmentSchema.nullable().optional(),
  threadId: safeSegmentSchema.nullable().optional(),
  idempotencyKey: safeSegmentSchema,
}).strict()

const webhookDescriptorSchema = z.object({
  surface: z.literal('webhook'),
  provider: safeProviderSchema,
  scopeId: safeSegmentSchema,
  deliveryId: safeSegmentSchema.optional(),
  /** Deterministic fallback digest when an external webhook provider omits a delivery ID. */
  payloadDigest: z.string().trim().toLowerCase().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().refine(
  value => Boolean(value.deliveryId || value.payloadDigest),
  { message: 'Webhook dedup requires either deliveryId or payloadDigest.' },
)

const automationDescriptorSchema = z.object({
  surface: z.literal('automation'),
  scheduleId: safeSegmentSchema,
  occurrenceId: safeSegmentSchema,
  targetThreadId: safeSegmentSchema.nullable().optional(),
}).strict()

const taskActivityDescriptorSchema = z.object({
  surface: z.literal('task_activity'),
  taskId: safeSegmentSchema,
  botId: safeSegmentSchema,
  activityKey: safeSegmentSchema,
}).strict()

const githubPrWakeDescriptorSchema = z.object({
  surface: z.literal('github_pr_wake'),
  runId: safeSegmentSchema,
  repository: safeSegmentSchema,
  headSha: safeSegmentSchema,
  suiteId: safeSegmentSchema,
  conclusion: safeSegmentSchema,
}).strict()

const runMessageDescriptorSchema = z.object({
  surface: z.literal('run_message'),
  userId: safeSegmentSchema,
  threadId: safeSegmentSchema,
  runId: safeSegmentSchema,
  eventKind: safeProviderSchema,
  sequenceKey: safeSegmentSchema,
}).strict()

export const eventDedupDescriptorSchema = z.discriminatedUnion('surface', [
  interactiveSubmissionDescriptorSchema,
  webhookDescriptorSchema,
  automationDescriptorSchema,
  taskActivityDescriptorSchema,
  githubPrWakeDescriptorSchema,
  runMessageDescriptorSchema,
])

export type EventDedupDescriptor = z.infer<typeof eventDedupDescriptorSchema>

export type EventDedupNamespace =
  | 'submission'
  | 'webhook'
  | 'automation'
  | 'task_activity'
  | 'github_pr_wake'
  | 'run_message'

export type BuildEventDedupKeyResult =
  | {
      readonly ok: true
      readonly dedupeKey: string
      readonly namespace: EventDedupNamespace
      readonly surface: EventEntrySurface
      readonly deterministic: true
    }
  | {
      readonly ok: false
      readonly code: 'invalid_dedup_descriptor'
      readonly reason: string
    }

function sha256Hex(parts: readonly (string | null)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/**
 * Build a deterministic, collision-free, namespaced deduplication key for any
 * multi-entry Thread event. Fails closed when required identity fields are missing
 * or contain control characters — never falls back to a random UUID.
 */
export function buildEventDedupKey(raw: unknown): BuildEventDedupKeyResult {
  const parsed = eventDedupDescriptorSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_dedup_descriptor',
      reason: 'Event deduplication descriptor is missing required identity fields or contains invalid characters.',
    }
  }

  const descriptor = parsed.data
  switch (descriptor.surface) {
    case 'web':
    case 'desktop':
    case 'api': {
      const digest = sha256Hex([
        'submission',
        descriptor.userId,
        descriptor.botId ?? null,
        descriptor.threadId ?? null,
        descriptor.idempotencyKey.toLowerCase(),
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}submission:${digest}`,
        namespace: 'submission',
        surface: descriptor.surface,
        deterministic: true,
      }
    }
    case 'webhook': {
      const identityKind = descriptor.deliveryId ? 'delivery' : 'body'
      const identityValue = descriptor.deliveryId ?? descriptor.payloadDigest!
      const digest = sha256Hex([
        'webhook',
        descriptor.provider,
        descriptor.scopeId,
        identityKind,
        identityValue,
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}webhook:${descriptor.provider}:${digest}`,
        namespace: 'webhook',
        surface: 'webhook',
        deterministic: true,
      }
    }
    case 'automation': {
      const digest = sha256Hex([
        'automation',
        descriptor.scheduleId,
        descriptor.occurrenceId,
        descriptor.targetThreadId ?? null,
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}automation:${digest}`,
        namespace: 'automation',
        surface: 'automation',
        deterministic: true,
      }
    }
    case 'task_activity': {
      const digest = sha256Hex([
        'task_activity',
        descriptor.taskId,
        descriptor.botId,
        descriptor.activityKey,
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}task_activity:${digest}`,
        namespace: 'task_activity',
        surface: 'task_activity',
        deterministic: true,
      }
    }
    case 'github_pr_wake': {
      const digest = sha256Hex([
        'github_pr_wake',
        descriptor.runId,
        descriptor.repository.toLowerCase(),
        descriptor.headSha.toLowerCase(),
        descriptor.suiteId,
        descriptor.conclusion.toLowerCase(),
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}github_pr_wake:${digest}`,
        namespace: 'github_pr_wake',
        surface: 'github_pr_wake',
        deterministic: true,
      }
    }
    case 'run_message': {
      const digest = sha256Hex([
        'run_message',
        descriptor.userId,
        descriptor.threadId,
        descriptor.runId,
        descriptor.eventKind,
        descriptor.sequenceKey,
      ])
      return {
        ok: true,
        dedupeKey: `${EVENT_DEDUP_KEY_PREFIX}run_message:${digest}`,
        namespace: 'run_message',
        surface: 'run_message',
        deterministic: true,
      }
    }
  }
}

/**
 * Recursively canonicalize a JSON-compatible value so object key ordering
 * (including PostgreSQL `jsonb` key reordering) does not alter its fingerprint.
 */
function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
    const entry = record[key]
    if (entry !== undefined) sorted[key] = canonicalizeJson(entry)
  }
  return sorted
}

/** Compute a SHA-256 fingerprint of a payload, immune to object key order. */
export function computePayloadFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeJson(payload))).digest('hex')
}

export type ExistingDedupKeyClassification =
  | { readonly valid: true; readonly reliability: 'canonical_deterministic' | 'legacy_deterministic' | 'ephemeral_non_idempotent'; readonly family: string }
  | { readonly valid: false; readonly reason: string }

const DETERMINISTIC_LEGACY_PREFIXES: readonly string[] = [
  'personal_submission:v1:',
  'telegram:',
  'run_finished:',
  'run_retried:',
  'run_credential_switched:',
  'run_quota_paused:',
  'issue_done:',
  'issue_status:',
  'issue_assigned:',
  'issue_activity:',
  'daily_briefing:',
  'artifact_submitted:',
  'github:',
  'github-body:',
  'github_ci_suite:',
  'thread-queue-control:',
  'matter_handoff:',
  'open_artifact_wake:',
  'suggestion:start:',
]

const EPHEMERAL_LEGACY_PREFIXES: readonly string[] = [
  'user_message:',
  'peer_message:',
  'run_report:',
  'run_question:',
  'run_blocked:',
  'ci-pending:',
]

/**
 * Classify a stored `coordinator_events.dedupeKey` as canonical deterministic,
 * legacy deterministic, or ephemeral/non-idempotent (UUID-suffixed).
 */
export function classifyEventDedupKey(key: string): ExistingDedupKeyClassification {
  if (typeof key !== 'string' || !key.length || key.length > MAX_DEDUP_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
    return { valid: false, reason: 'Dedup key is empty, overlong, or contains whitespace/control characters.' }
  }
  if (key.startsWith(EVENT_DEDUP_KEY_PREFIX)) {
    const rest = key.slice(EVENT_DEDUP_KEY_PREFIX.length)
    const family = rest.split(':')[0] ?? ''
    if (!family) return { valid: false, reason: 'Canonical dedup key is missing namespace.' }
    return { valid: true, reliability: 'canonical_deterministic', family }
  }
  for (const prefix of DETERMINISTIC_LEGACY_PREFIXES) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      return { valid: true, reliability: 'legacy_deterministic', family: prefix.replace(/:$/, '') }
    }
  }
  for (const prefix of EPHEMERAL_LEGACY_PREFIXES) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      return { valid: true, reliability: 'ephemeral_non_idempotent', family: prefix.replace(/:$/, '') }
    }
  }
  return { valid: false, reason: 'Unrecognized dedup key namespace.' }
}

export const EVENT_DELIVERY_STATUSES = [
  'pending',
  'delivering',
  'delivered',
  'failed',
  'cancelled',
] as const

export type EventDeliveryStatus = (typeof EVENT_DELIVERY_STATUSES)[number]

export interface ExistingEventReceipt {
  readonly dedupeKey: string
  readonly userId: string
  readonly targetThreadId: string | null
  readonly payloadFingerprint: string
  readonly status: EventDeliveryStatus
  readonly attempt: number
}

export interface IncomingEventEnvelope {
  readonly dedupeKey: string
  readonly userId: string
  readonly targetThreadId: string | null
  readonly payloadFingerprint: string
  readonly allowRetryFailed?: boolean
  readonly maxAttempts?: number
}

export type EventReplayDecision =
  | { readonly decision: 'enqueue'; readonly reason: 'new_event'; readonly shouldExecute: true; readonly shouldWake: true; readonly attempt: 1 }
  | { readonly decision: 'suppress_duplicate'; readonly reason: 'already_in_flight' | 'already_completed' | 'already_cancelled' | 'terminal_failure_exhausted'; readonly shouldExecute: false; readonly shouldWake: false }
  | { readonly decision: 'requeue_recovery'; readonly reason: 'retryable_failure'; readonly shouldExecute: true; readonly shouldWake: true; readonly attempt: number }
  | { readonly decision: 'reject_conflict'; readonly reason: 'dedupe_key_mismatch' | 'payload_or_target_mismatch'; readonly shouldExecute: false; readonly shouldWake: false }

export const DEFAULT_MAX_EVENT_ATTEMPTS = 3

/**
 * Decide how an incoming event should be handled against an optional existing
 * outbox receipt. Guarantees that identical replays never trigger duplicate
 * execution, while mismatched payloads/targets under the same key fail closed.
 */
export function evaluateEventReplay(
  incoming: IncomingEventEnvelope,
  existing: ExistingEventReceipt | null | undefined,
): EventReplayDecision {
  if (!existing) {
    return { decision: 'enqueue', reason: 'new_event', shouldExecute: true, shouldWake: true, attempt: 1 }
  }

  if (existing.dedupeKey !== incoming.dedupeKey) {
    return { decision: 'reject_conflict', reason: 'dedupe_key_mismatch', shouldExecute: false, shouldWake: false }
  }

  if (
    existing.userId !== incoming.userId
    || existing.targetThreadId !== incoming.targetThreadId
    || existing.payloadFingerprint !== incoming.payloadFingerprint
  ) {
    return { decision: 'reject_conflict', reason: 'payload_or_target_mismatch', shouldExecute: false, shouldWake: false }
  }

  switch (existing.status) {
    case 'pending':
    case 'delivering':
      return { decision: 'suppress_duplicate', reason: 'already_in_flight', shouldExecute: false, shouldWake: false }
    case 'delivered':
      return { decision: 'suppress_duplicate', reason: 'already_completed', shouldExecute: false, shouldWake: false }
    case 'cancelled':
      return { decision: 'suppress_duplicate', reason: 'already_cancelled', shouldExecute: false, shouldWake: false }
    case 'failed': {
      const maxAttempts = incoming.maxAttempts ?? DEFAULT_MAX_EVENT_ATTEMPTS
      if (incoming.allowRetryFailed === true && existing.attempt < maxAttempts) {
        return {
          decision: 'requeue_recovery',
          reason: 'retryable_failure',
          shouldExecute: true,
          shouldWake: true,
          attempt: existing.attempt + 1,
        }
      }
      return {
        decision: 'suppress_duplicate',
        reason: 'terminal_failure_exhausted',
        shouldExecute: false,
        shouldWake: false,
      }
    }
  }
}

export const RECOVERY_SCHEDULERS = [
  'eve_native_scheduler',
  'cloudflare_due_timer',
  'cron_backstop',
] as const

export type RecoveryScheduler = (typeof RECOVERY_SCHEDULERS)[number]

export interface RecoveryEvaluationInput {
  readonly scheduler: RecoveryScheduler
  readonly nowMs: number
  readonly status: 'queued' | 'running' | 'delivered' | 'completed' | 'failed' | 'cancelled' | 'stopped'
  readonly leaseUntilMs: number | null
  readonly outboxQueuedWithSameKey: boolean
  readonly recoveryAttempts: number
  readonly maxRecoveryAttempts?: number
}

export type RecoveryEvaluationResult =
  | { readonly action: 'skip'; readonly reason: 'already_terminal' | 'active_lease_held' | 'outbox_already_queued' }
  | { readonly action: 'dead_letter'; readonly reason: 'recovery_budget_exhausted' }
  | { readonly action: 'recover'; readonly reason: 'lease_expired_or_unclaimed'; readonly nextAttempt: number; readonly preservesNativeScheduler: true }

export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 3

/**
 * Evaluate whether a recovery sweep (Eve native scheduler, Cloudflare due timer,
 * or cron backstop) may reclaim and re-drive an item without causing duplicate
 * consumption or bypassing native scheduling leases.
 */
export function evaluateRecoveryAction(input: RecoveryEvaluationInput): RecoveryEvaluationResult {
  if (
    input.status === 'delivered'
    || input.status === 'completed'
    || input.status === 'cancelled'
    || input.status === 'stopped'
  ) {
    return { action: 'skip', reason: 'already_terminal' }
  }

  if (input.leaseUntilMs !== null && input.leaseUntilMs > input.nowMs) {
    return { action: 'skip', reason: 'active_lease_held' }
  }

  if (input.outboxQueuedWithSameKey && input.scheduler === 'cron_backstop') {
    return { action: 'skip', reason: 'outbox_already_queued' }
  }

  const maxAttempts = input.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS
  if (input.recoveryAttempts >= maxAttempts) {
    return { action: 'dead_letter', reason: 'recovery_budget_exhausted' }
  }

  return {
    action: 'recover',
    reason: 'lease_expired_or_unclaimed',
    nextAttempt: input.recoveryAttempts + 1,
    preservesNativeScheduler: true,
  }
}
