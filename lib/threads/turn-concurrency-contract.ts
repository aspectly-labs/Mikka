/**
 * Pure domain contract for in-flight Thread turn concurrency: `steer` (mid-turn
 * guidance), `queue` (FIFO follow-up), and `interrupt` (stop current turn and
 * supersede on the same Thread) (ADR 2026-12-06-1325, #4073).
 *
 * Invariants:
 * - All three concurrency actions operate strictly within the existing Thread
 *   (`createsSiblingThread: false`, `preservesThreadIdentity: true`) and are
 *   explicitly distinct from non-destructive sibling `fork`.
 * - The Thread's `environmentId` (including `null` for non-Environment Threads)
 *   is immutable across every steer, queue, and interrupt action.
 * - `steer` and `queue` never stop the active turn; only `interrupt` stops the
 *   in-flight turn on the same Thread.
 * - No permission approvals or consent prompts are ever added.
 */

export const TURN_CONCURRENCY_MODES = ['steer', 'queue', 'interrupt'] as const
export type TurnConcurrencyMode = (typeof TURN_CONCURRENCY_MODES)[number]

export const MAX_QUEUED_TURNS = 20

export type ThreadTurnActivity =
  | 'idle'
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'stopped'

export type ThreadTurnLifecycle = 'active' | 'archived' | 'deleted'

const STEERABLE_ACTIVITIES: ReadonlySet<ThreadTurnActivity> = new Set([
  'running',
  'waiting_input',
  'paused',
])

const IN_FLIGHT_ACTIVITIES: ReadonlySet<ThreadTurnActivity> = new Set([
  'queued',
  'running',
  'waiting_input',
  'paused',
])

export interface TurnConcurrencyModeSemantics {
  readonly mode: TurnConcurrencyMode
  readonly stopsCurrentTurn: boolean
  readonly deliversMidTurn: boolean
  readonly enqueuesAfterCurrent: boolean
  readonly preservesThreadIdentity: true
  readonly createsSiblingThread: false
  readonly displacesOtherThreads: false
  readonly requiresPermissionApproval: false
}

function defineConcurrencyMode(
  mode: TurnConcurrencyMode,
  spec: Pick<TurnConcurrencyModeSemantics, 'stopsCurrentTurn' | 'deliversMidTurn' | 'enqueuesAfterCurrent'>,
): TurnConcurrencyModeSemantics {
  return Object.freeze({
    mode,
    ...spec,
    preservesThreadIdentity: true as const,
    createsSiblingThread: false as const,
    displacesOtherThreads: false as const,
    requiresPermissionApproval: false as const,
  })
}

export const TURN_CONCURRENCY_SEMANTICS: Readonly<Record<TurnConcurrencyMode, TurnConcurrencyModeSemantics>> = Object.freeze({
  steer: defineConcurrencyMode('steer', {
    stopsCurrentTurn: false,
    deliversMidTurn: true,
    enqueuesAfterCurrent: false,
  }),
  queue: defineConcurrencyMode('queue', {
    stopsCurrentTurn: false,
    deliversMidTurn: false,
    enqueuesAfterCurrent: true,
  }),
  interrupt: defineConcurrencyMode('interrupt', {
    stopsCurrentTurn: true,
    deliversMidTurn: false,
    enqueuesAfterCurrent: false,
  }),
})

export interface ConcurrentThreadSnapshot {
  readonly id: string
  readonly workspaceId: string
  readonly environmentId: string | null
  readonly lifecycleState: ThreadTurnLifecycle
  readonly activity: ThreadTurnActivity
  readonly pendingClientMessageIds: readonly string[]
}

export interface TurnConcurrencyRequest {
  readonly mode: TurnConcurrencyMode
  readonly workspaceId: string
  readonly actorId: string
  readonly thread: ConcurrentThreadSnapshot
  readonly messageText: string
  readonly clientMessageId?: string | null
  /** Optional environment assertion: must match `thread.environmentId` if provided. */
  readonly requestedEnvironmentId?: string | null
  /** Optional for `interrupt`: whether to also clear queued follow-ups (default `true`). */
  readonly clearPendingQueue?: boolean
  /** Optional custom queue limit (clamped to `1..MAX_QUEUED_TURNS`). */
  readonly maxQueuedTurns?: number
}

export type TurnConcurrencyErrorCode =
  | 'turn_mode_invalid'
  | 'turn_workspace_required'
  | 'turn_actor_required'
  | 'turn_thread_required'
  | 'turn_cross_workspace_forbidden'
  | 'turn_thread_archived'
  | 'turn_thread_deleted'
  | 'turn_message_empty'
  | 'turn_environment_immutable'
  | 'turn_thread_not_steerable'
  | 'turn_thread_not_active'
  | 'turn_duplicate_client_message'
  | 'turn_queue_full'

export type TurnConcurrencyDecision =
  | {
      readonly ok: true
      readonly mode: TurnConcurrencyMode
      readonly threadId: string
      readonly workspaceId: string
      readonly environmentId: string | null
      readonly stopsCurrentTurn: boolean
      readonly deliversMidTurn: boolean
      readonly enqueuesAfterCurrent: boolean
      readonly queuePosition: number | null
      readonly clearsPendingQueue: boolean
      readonly preservesThreadIdentity: true
      readonly createsSiblingThread: false
      readonly displacesOtherThreads: false
      readonly requiresPermissionApproval: false
    }
  | {
      readonly ok: false
      readonly code: TurnConcurrencyErrorCode
    }

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isTurnConcurrencyMode(value: unknown): value is TurnConcurrencyMode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TURN_CONCURRENCY_SEMANTICS, value)
}

export function getTurnConcurrencySemantics(mode: unknown): TurnConcurrencyModeSemantics | null {
  return isTurnConcurrencyMode(mode) ? TURN_CONCURRENCY_SEMANTICS[mode] : null
}

export function evaluateTurnConcurrencyRequest(input: TurnConcurrencyRequest): TurnConcurrencyDecision {
  if (!isTurnConcurrencyMode(input.mode)) return { ok: false, code: 'turn_mode_invalid' }
  if (!isNonEmptyId(input.workspaceId)) return { ok: false, code: 'turn_workspace_required' }
  if (!isNonEmptyId(input.actorId)) return { ok: false, code: 'turn_actor_required' }
  if (!isNonEmptyId(input.thread?.id)) return { ok: false, code: 'turn_thread_required' }
  if (input.thread.workspaceId !== input.workspaceId) return { ok: false, code: 'turn_cross_workspace_forbidden' }
  if (input.thread.lifecycleState === 'deleted') return { ok: false, code: 'turn_thread_deleted' }
  if (input.thread.lifecycleState === 'archived') return { ok: false, code: 'turn_thread_archived' }
  if (!isNonEmptyId(input.messageText)) return { ok: false, code: 'turn_message_empty' }

  if (input.requestedEnvironmentId !== undefined && input.requestedEnvironmentId !== input.thread.environmentId) {
    return { ok: false, code: 'turn_environment_immutable' }
  }

  const clientMessageId = isNonEmptyId(input.clientMessageId) ? input.clientMessageId : null
  if (clientMessageId !== null && input.thread.pendingClientMessageIds.includes(clientMessageId)) {
    return { ok: false, code: 'turn_duplicate_client_message' }
  }

  if (input.mode === 'steer' && !STEERABLE_ACTIVITIES.has(input.thread.activity)) {
    return { ok: false, code: 'turn_thread_not_steerable' }
  }

  if ((input.mode === 'queue' || input.mode === 'interrupt') && !IN_FLIGHT_ACTIVITIES.has(input.thread.activity)) {
    return { ok: false, code: 'turn_thread_not_active' }
  }

  const queueLimit = Math.max(1, Math.min(MAX_QUEUED_TURNS, input.maxQueuedTurns ?? MAX_QUEUED_TURNS))
  if (input.mode === 'queue' && input.thread.pendingClientMessageIds.length >= queueLimit) {
    return { ok: false, code: 'turn_queue_full' }
  }

  const semantics = TURN_CONCURRENCY_SEMANTICS[input.mode]
  return {
    ok: true,
    mode: input.mode,
    threadId: input.thread.id,
    workspaceId: input.workspaceId,
    environmentId: input.thread.environmentId,
    stopsCurrentTurn: semantics.stopsCurrentTurn,
    deliversMidTurn: semantics.deliversMidTurn,
    enqueuesAfterCurrent: semantics.enqueuesAfterCurrent,
    queuePosition: input.mode === 'queue' ? input.thread.pendingClientMessageIds.length + 1 : null,
    clearsPendingQueue: input.mode === 'interrupt' ? input.clearPendingQueue !== false : false,
    preservesThreadIdentity: true,
    createsSiblingThread: false,
    displacesOtherThreads: false,
    requiresPermissionApproval: false,
  }
}
