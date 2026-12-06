import { createHash } from 'node:crypto'
import { z } from 'zod'
import { userWorkStatusSchema, type UserWorkStatus } from '../user-work-status'

/**
 * Canonical Thread notification routing & deduplication contract (Mikka #4075).
 *
 * Driven strictly by the canonical 6-state `UserWorkStatus` (`needs_you`, `blocked`,
 * `done` notify; `working`, `waiting`, `archived` stay silent). Thread-first by
 * design: requires no `Task` and never exposes internal execution `Run` identifiers.
 */
export const NOTIFICATION_CHANNELS = [
  'in_app',
  'desktop_push',
  'mobile_push',
  'email',
  'telegram',
] as const

export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]
export const notificationChannelSchema = z.enum(NOTIFICATION_CHANNELS)

export const NOTIFICATION_PRIORITIES = ['urgent', 'normal', 'silent'] as const
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number]

export const THREAD_NOTIFICATION_DEDUP_PREFIX = 'thread_notification:v1:'
export const DEFAULT_NOTIFICATION_COOLDOWN_MS = 60_000

export interface ThreadNotificationStatusPolicy {
  readonly status: UserWorkStatus
  readonly notify: boolean
  readonly priority: NotificationPriority
  readonly defaultChannels: readonly NotificationChannel[]
}

function defineStatusPolicy(
  status: UserWorkStatus,
  notify: boolean,
  priority: NotificationPriority,
  defaultChannels: readonly NotificationChannel[],
): ThreadNotificationStatusPolicy {
  return Object.freeze({
    status,
    notify,
    priority,
    defaultChannels: Object.freeze([...defaultChannels]),
  })
}

export const THREAD_NOTIFICATION_POLICIES: Readonly<Record<UserWorkStatus, ThreadNotificationStatusPolicy>> = Object.freeze({
  needs_you: defineStatusPolicy('needs_you', true, 'urgent', ['in_app', 'desktop_push', 'mobile_push', 'telegram']),
  blocked: defineStatusPolicy('blocked', true, 'urgent', ['in_app', 'desktop_push', 'mobile_push']),
  done: defineStatusPolicy('done', true, 'normal', ['in_app', 'desktop_push']),
  working: defineStatusPolicy('working', false, 'silent', []),
  waiting: defineStatusPolicy('waiting', false, 'silent', []),
  archived: defineStatusPolicy('archived', false, 'silent', []),
})

const nonEmptyIdSchema = z.string().trim().min(1).max(200)

export const threadNotificationInputSchema = z.object({
  workspaceId: nonEmptyIdSchema,
  recipientUserId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema,
  fromStatus: userWorkStatusSchema.nullable().optional(),
  toStatus: userWorkStatusSchema,
  transitionEpoch: nonEmptyIdSchema,
  nowMs: z.number().int().nonnegative(),
  enabledChannels: z.array(notificationChannelSchema).optional(),
  muted: z.boolean().default(false),
  recipientViewingThread: z.boolean().default(false),
  inQuietHours: z.boolean().default(false),
  urgentBypassQuietHours: z.boolean().default(false),
  forceRenotify: z.boolean().default(false),
  existingDedupKey: z.string().trim().min(1).max(256).nullable().optional(),
  lastNotifiedAtMs: z.number().int().nonnegative().nullable().optional(),
  cooldownMs: z.number().int().nonnegative().default(DEFAULT_NOTIFICATION_COOLDOWN_MS),
}).strict()

export type ThreadNotificationInput = z.input<typeof threadNotificationInputSchema>

export type ThreadNotificationSuppressionReason =
  | 'invalid_input'
  | 'non_notifying_status'
  | 'unchanged_status'
  | 'muted'
  | 'recipient_active_in_thread'
  | 'duplicate_notification'
  | 'cooldown_active'
  | 'no_enabled_channels'

export type ThreadNotificationDecision =
  | {
      readonly action: 'deliver'
      readonly status: UserWorkStatus
      readonly priority: Exclude<NotificationPriority, 'silent'>
      readonly channels: readonly NotificationChannel[]
      readonly dedupeKey: string
      readonly quietHoursApplied: boolean
      readonly requiresTask: false
      readonly exposesRun: false
    }
  | {
      readonly action: 'suppress'
      readonly reason: ThreadNotificationSuppressionReason
      readonly dedupeKey: string | null
      readonly requiresTask: false
      readonly exposesRun: false
    }

/** Look up the canonical notification policy for a `UserWorkStatus`. */
export function getThreadNotificationPolicy(status: UserWorkStatus): ThreadNotificationStatusPolicy {
  return THREAD_NOTIFICATION_POLICIES[status]
}

/**
 * Compute a deterministic deduplication key for a recipient's Thread status
 * transition so duplicate polls or replayed events never double-notify.
 */
export function buildThreadNotificationDedupKey(input: {
  recipientUserId: string
  threadId: string
  toStatus: UserWorkStatus
  transitionEpoch: string
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      input.recipientUserId.trim(),
      input.threadId.trim(),
      input.toStatus,
      input.transitionEpoch.trim(),
    ]))
    .digest('hex')
  return `${THREAD_NOTIFICATION_DEDUP_PREFIX}${digest}`
}

/**
 * Evaluate whether a Thread's `UserWorkStatus` transition should emit a
 * notification, which channels should receive it, and its deduplication key.
 */
export function evaluateThreadNotification(raw: unknown): ThreadNotificationDecision {
  const parsed = threadNotificationInputSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      action: 'suppress',
      reason: 'invalid_input',
      dedupeKey: null,
      requiresTask: false,
      exposesRun: false,
    }
  }

  const input = parsed.data
  const policy = THREAD_NOTIFICATION_POLICIES[input.toStatus]
  const dedupeKey = buildThreadNotificationDedupKey({
    recipientUserId: input.recipientUserId,
    threadId: input.threadId,
    toStatus: input.toStatus,
    transitionEpoch: input.transitionEpoch,
  })

  if (!policy.notify || policy.priority === 'silent') {
    return {
      action: 'suppress',
      reason: 'non_notifying_status',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  if (input.fromStatus === input.toStatus && !input.forceRenotify) {
    return {
      action: 'suppress',
      reason: 'unchanged_status',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  if (input.muted) {
    return {
      action: 'suppress',
      reason: 'muted',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  if (input.recipientViewingThread) {
    return {
      action: 'suppress',
      reason: 'recipient_active_in_thread',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  if (input.existingDedupKey && input.existingDedupKey === dedupeKey) {
    return {
      action: 'suppress',
      reason: 'duplicate_notification',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  if (
    policy.priority !== 'urgent'
    && input.lastNotifiedAtMs != null
    && input.nowMs - input.lastNotifiedAtMs < input.cooldownMs
  ) {
    return {
      action: 'suppress',
      reason: 'cooldown_active',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  const allowedSet = input.enabledChannels ? new Set(input.enabledChannels) : null
  let channels = allowedSet
    ? policy.defaultChannels.filter(channel => allowedSet.has(channel))
    : [...policy.defaultChannels]

  let quietHoursApplied = false
  if (input.inQuietHours && !(input.urgentBypassQuietHours && policy.priority === 'urgent')) {
    quietHoursApplied = true
    channels = channels.filter(channel => channel === 'in_app')
  }

  if (channels.length === 0) {
    return {
      action: 'suppress',
      reason: 'no_enabled_channels',
      dedupeKey,
      requiresTask: false,
      exposesRun: false,
    }
  }

  return {
    action: 'deliver',
    status: input.toStatus,
    priority: policy.priority,
    channels,
    dedupeKey,
    quietHoursApplied,
    requiresTask: false,
    exposesRun: false,
  }
}
