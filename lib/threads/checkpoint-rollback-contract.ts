/**
 * Pure domain contract for in-place Thread checkpoint rollback and redo
 * (ADR 2026-12-06-1325, #4073).
 *
 * Invariants:
 * - Rolling back or redoing a checkpoint operates strictly in-place on the
 *   existing Thread (`preservesThreadIdentity: true`, `createsNewThread: false`),
 *   keeps `environmentId` (including `null`) immutable, never mutates a linked
 *   Task (`mutatesLinkedTask: false`), and never exposes internal `runId`s.
 * - Rollback ALWAYS retains a pre-rollback snapshot (`redoCheckpoint`) so the
 *   user can safely redo without losing work.
 * - If the Thread is actively executing, rollback safely stops in-flight
 *   execution before restoring the target checkpoint.
 */

export type CheckpointThreadLifecycle = 'active' | 'archived' | 'deleted'
export type CheckpointThreadActivity = 'idle' | 'queued' | 'running' | 'waiting_input' | 'paused' | 'completed' | 'failed' | 'stopped'

const ACTIVE_EXECUTION_STATES: ReadonlySet<CheckpointThreadActivity> = new Set([
  'queued',
  'running',
  'waiting_input',
  'paused',
])

export interface ThreadCheckpointRecord {
  readonly checkpointId: string
  readonly threadId: string
  readonly workspaceId: string
  readonly environmentId: string | null
  readonly turnSeq: number
  readonly createdAtMs: number
  readonly kind: 'turn' | 'compaction' | 'pre_rollback_redo'
}

export interface RollbackThreadSnapshot {
  readonly id: string
  readonly workspaceId: string
  readonly ownerId: string
  readonly environmentId: string | null
  readonly taskId: string | null
  readonly lifecycleState: CheckpointThreadLifecycle
  readonly activity: CheckpointThreadActivity
  readonly currentHeadTurnSeq: number
  readonly activeCheckpointId: string
}

export interface CheckpointActor {
  readonly userId: string
  readonly workspaceId: string
  readonly isWorkspaceAdmin: boolean
}

export interface ThreadCheckpointRollbackRequest {
  readonly actor: CheckpointActor
  readonly thread: RollbackThreadSnapshot
  readonly targetCheckpoint: ThreadCheckpointRecord
  readonly redoCheckpointId: string
  readonly nowMs: number
  readonly requestedEnvironmentId?: string | null
  readonly createNewThread?: boolean
  readonly discardPreRollbackSnapshot?: boolean
  readonly cascadeToTask?: boolean
  readonly exposeRunId?: boolean
}

export type CheckpointRollbackErrorCode =
  | 'rollback_thread_required'
  | 'rollback_actor_required'
  | 'rollback_cross_workspace_forbidden'
  | 'rollback_permission_denied'
  | 'rollback_thread_archived'
  | 'rollback_thread_deleted'
  | 'rollback_checkpoint_mismatch'
  | 'rollback_environment_mismatch'
  | 'rollback_target_not_earlier'
  | 'rollback_redo_id_required'
  | 'rollback_redo_snapshot_required'
  | 'rollback_new_thread_forbidden'
  | 'rollback_task_cascade_forbidden'
  | 'rollback_run_id_exposure_forbidden'

export type ThreadCheckpointRollbackDecision =
  | {
      readonly ok: true
      readonly action: 'rollback'
      readonly threadId: string
      readonly workspaceId: string
      readonly environmentId: string | null
      readonly restoredCheckpointId: string
      readonly restoredTurnSeq: number
      readonly stopActiveExecution: boolean
      readonly redoCheckpoint: ThreadCheckpointRecord
      readonly preservesThreadIdentity: true
      readonly createsNewThread: false
      readonly mutatesLinkedTask: false
      readonly exposesRunId: false
    }
  | {
      readonly ok: false
      readonly code: CheckpointRollbackErrorCode
    }

export interface ThreadCheckpointRedoRequest {
  readonly actor: CheckpointActor
  readonly thread: RollbackThreadSnapshot
  readonly redoCheckpoint: ThreadCheckpointRecord
  readonly requestedEnvironmentId?: string | null
  readonly createNewThread?: boolean
  readonly exposeRunId?: boolean
}

export type CheckpointRedoErrorCode =
  | 'redo_thread_required'
  | 'redo_actor_required'
  | 'redo_cross_workspace_forbidden'
  | 'redo_permission_denied'
  | 'redo_thread_archived'
  | 'redo_thread_deleted'
  | 'redo_checkpoint_mismatch'
  | 'redo_checkpoint_not_redo_kind'
  | 'redo_environment_mismatch'
  | 'redo_target_not_forward'
  | 'redo_new_thread_forbidden'
  | 'redo_run_id_exposure_forbidden'

export type ThreadCheckpointRedoDecision =
  | {
      readonly ok: true
      readonly action: 'redo'
      readonly threadId: string
      readonly workspaceId: string
      readonly environmentId: string | null
      readonly restoredCheckpointId: string
      readonly restoredTurnSeq: number
      readonly stopActiveExecution: boolean
      readonly preservesThreadIdentity: true
      readonly createsNewThread: false
      readonly mutatesLinkedTask: false
      readonly exposesRunId: false
    }
  | {
      readonly ok: false
      readonly code: CheckpointRedoErrorCode
    }

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

type SharedCheckpointAction = 'rollback' | 'redo'
type SharedCheckpointError<Action extends SharedCheckpointAction> =
  | `${Action}_thread_required`
  | `${Action}_actor_required`
  | `${Action}_cross_workspace_forbidden`
  | `${Action}_permission_denied`
  | `${Action}_thread_archived`
  | `${Action}_thread_deleted`
  | `${Action}_checkpoint_mismatch`
  | `${Action}_environment_mismatch`
  | `${Action}_new_thread_forbidden`
  | `${Action}_run_id_exposure_forbidden`

function validateSharedCheckpointGuards<Action extends SharedCheckpointAction>(
  action: Action,
  input: {
    readonly actor: CheckpointActor | undefined
    readonly thread: RollbackThreadSnapshot | undefined
    readonly checkpoint: ThreadCheckpointRecord | undefined
    readonly requestedEnvironmentId?: string | null
    readonly createNewThread?: boolean
    readonly exposeRunId?: boolean
  },
): SharedCheckpointError<Action> | null {
  if (!isNonEmptyId(input.thread?.id)) return `${action}_thread_required`
  if (!isNonEmptyId(input.actor?.userId) || !isNonEmptyId(input.actor?.workspaceId)) return `${action}_actor_required`
  if (input.actor.workspaceId !== input.thread.workspaceId) return `${action}_cross_workspace_forbidden`
  if (!input.actor.isWorkspaceAdmin && input.actor.userId !== input.thread.ownerId) return `${action}_permission_denied`
  if (input.thread.lifecycleState === 'deleted') return `${action}_thread_deleted`
  if (input.thread.lifecycleState === 'archived') return `${action}_thread_archived`
  if (
    !input.checkpoint ||
    !isNonEmptyId(input.checkpoint.checkpointId) ||
    input.checkpoint.threadId !== input.thread.id ||
    input.checkpoint.workspaceId !== input.thread.workspaceId
  ) {
    return `${action}_checkpoint_mismatch`
  }
  if (
    input.checkpoint.environmentId !== input.thread.environmentId ||
    (input.requestedEnvironmentId !== undefined && input.requestedEnvironmentId !== input.thread.environmentId)
  ) {
    return `${action}_environment_mismatch`
  }
  if (input.createNewThread) return `${action}_new_thread_forbidden`
  if (input.exposeRunId) return `${action}_run_id_exposure_forbidden`
  return null
}

export function evaluateThreadCheckpointRollback(input: ThreadCheckpointRollbackRequest): ThreadCheckpointRollbackDecision {
  const sharedError = validateSharedCheckpointGuards('rollback', {
    actor: input.actor,
    thread: input.thread,
    checkpoint: input.targetCheckpoint,
    requestedEnvironmentId: input.requestedEnvironmentId,
    createNewThread: input.createNewThread,
    exposeRunId: input.exposeRunId,
  })
  if (sharedError) return { ok: false, code: sharedError }
  if (input.discardPreRollbackSnapshot) return { ok: false, code: 'rollback_redo_snapshot_required' }
  if (input.cascadeToTask) return { ok: false, code: 'rollback_task_cascade_forbidden' }
  if (!isNonEmptyId(input.redoCheckpointId) || input.redoCheckpointId === input.targetCheckpoint.checkpointId) {
    return { ok: false, code: 'rollback_redo_id_required' }
  }
  if (
    !Number.isInteger(input.targetCheckpoint.turnSeq) ||
    input.targetCheckpoint.turnSeq < 0 ||
    input.targetCheckpoint.turnSeq >= input.thread.currentHeadTurnSeq
  ) {
    return { ok: false, code: 'rollback_target_not_earlier' }
  }

  return {
    ok: true,
    action: 'rollback',
    threadId: input.thread.id,
    workspaceId: input.thread.workspaceId,
    environmentId: input.thread.environmentId,
    restoredCheckpointId: input.targetCheckpoint.checkpointId,
    restoredTurnSeq: input.targetCheckpoint.turnSeq,
    stopActiveExecution: ACTIVE_EXECUTION_STATES.has(input.thread.activity),
    redoCheckpoint: Object.freeze({
      checkpointId: input.redoCheckpointId,
      threadId: input.thread.id,
      workspaceId: input.thread.workspaceId,
      environmentId: input.thread.environmentId,
      turnSeq: input.thread.currentHeadTurnSeq,
      createdAtMs: input.nowMs,
      kind: 'pre_rollback_redo' as const,
    }),
    preservesThreadIdentity: true,
    createsNewThread: false,
    mutatesLinkedTask: false,
    exposesRunId: false,
  }
}

export function evaluateThreadCheckpointRedo(input: ThreadCheckpointRedoRequest): ThreadCheckpointRedoDecision {
  const sharedError = validateSharedCheckpointGuards('redo', {
    actor: input.actor,
    thread: input.thread,
    checkpoint: input.redoCheckpoint,
    requestedEnvironmentId: input.requestedEnvironmentId,
    createNewThread: input.createNewThread,
    exposeRunId: input.exposeRunId,
  })
  if (sharedError) return { ok: false, code: sharedError }
  if (input.redoCheckpoint.kind !== 'pre_rollback_redo') {
    return { ok: false, code: 'redo_checkpoint_not_redo_kind' }
  }
  if (
    !Number.isInteger(input.redoCheckpoint.turnSeq) ||
    input.redoCheckpoint.turnSeq <= input.thread.currentHeadTurnSeq
  ) {
    return { ok: false, code: 'redo_target_not_forward' }
  }

  return {
    ok: true,
    action: 'redo',
    threadId: input.thread.id,
    workspaceId: input.thread.workspaceId,
    environmentId: input.thread.environmentId,
    restoredCheckpointId: input.redoCheckpoint.checkpointId,
    restoredTurnSeq: input.redoCheckpoint.turnSeq,
    stopActiveExecution: ACTIVE_EXECUTION_STATES.has(input.thread.activity),
    preservesThreadIdentity: true,
    createsNewThread: false,
    mutatesLinkedTask: false,
    exposesRunId: false,
  }
}
