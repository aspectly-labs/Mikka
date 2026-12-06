/**
 * Pure domain contract for Thread archive, unarchive, and history/artifact
 * retention (ADR 2026-12-06-1325, #4073).
 *
 * Invariants:
 * - Archiving a Thread safely stops active execution, makes the Thread read-only,
 *   retains full message history and Artifacts, and NEVER mutates, closes, or
 *   deletes a linked Task.
 * - `bot_home` primary chats cannot be archived.
 * - Unarchiving restores write access while keeping the Thread's immutable
 *   `environmentId` intact and never auto-resuming previously stopped work.
 * - Archived Threads may still be read and non-destructively forked.
 */

export const THREAD_LIFECYCLE_STATES = ['active', 'archived', 'deleted'] as const
export type ThreadLifecycleState = (typeof THREAD_LIFECYCLE_STATES)[number]

export type ThreadExecutionActivity = 'idle' | 'queued' | 'running' | 'waiting_input' | 'paused' | 'completed' | 'failed' | 'stopped'

const ACTIVE_EXECUTION_STATES: ReadonlySet<ThreadExecutionActivity> = new Set([
  'queued',
  'running',
  'waiting_input',
  'paused',
])

export interface ArchivableThreadSnapshot {
  readonly id: string
  readonly workspaceId: string
  readonly ownerId: string
  readonly environmentId: string | null
  readonly taskId: string | null
  readonly kind: 'work_thread' | 'bot_home' | 'group_chat'
  readonly lifecycleState: ThreadLifecycleState
  readonly activity: ThreadExecutionActivity
  readonly artifactCount: number
}

export interface ArchiveActor {
  readonly userId: string
  readonly workspaceId: string
  readonly isWorkspaceAdmin: boolean
}

export interface ArchiveThreadRequest {
  readonly actor: ArchiveActor
  readonly thread: ArchivableThreadSnapshot
  /** Must never be true: archiving a Thread never mutates or cascades to a linked Task. */
  readonly cascadeToTask?: boolean
  /** Must never be true: archiving preserves all Artifacts. */
  readonly deleteArtifacts?: boolean
  /** Must never be true: archiving preserves full read-only Thread history. */
  readonly purgeHistory?: boolean
}

export type ArchiveThreadErrorCode =
  | 'archive_thread_id_required'
  | 'archive_actor_required'
  | 'archive_cross_workspace_forbidden'
  | 'archive_permission_denied'
  | 'archive_bot_home_forbidden'
  | 'archive_thread_deleted'
  | 'archive_already_archived'
  | 'archive_task_cascade_forbidden'
  | 'archive_artifact_deletion_forbidden'
  | 'archive_history_purge_forbidden'

export type ArchiveThreadDecision =
  | {
      readonly ok: true
      readonly action: 'archive'
      readonly threadId: string
      readonly workspaceId: string
      readonly nextLifecycleState: 'archived'
      readonly stopActiveExecution: boolean
      readonly preservesHistory: true
      readonly preservesArtifacts: true
      readonly preservedArtifactCount: number
      readonly readOnlyWhileArchived: true
      readonly mutatesLinkedTask: false
      readonly linkedTaskId: string | null
    }
  | {
      readonly ok: false
      readonly code: ArchiveThreadErrorCode
    }

export interface UnarchiveThreadRequest {
  readonly actor: ArchiveActor
  readonly thread: ArchivableThreadSnapshot
  /** Optional environment assertion: if supplied, must match the Thread's immutable `environmentId`. */
  readonly requestedEnvironmentId?: string | null
  /** Must never be true: unarchiving never auto-resumes previously stopped execution. */
  readonly autoResumeExecution?: boolean
}

export type UnarchiveThreadErrorCode =
  | 'unarchive_thread_id_required'
  | 'unarchive_actor_required'
  | 'unarchive_cross_workspace_forbidden'
  | 'unarchive_permission_denied'
  | 'unarchive_thread_deleted'
  | 'unarchive_not_archived'
  | 'unarchive_environment_mismatch'
  | 'unarchive_auto_resume_forbidden'

export type UnarchiveThreadDecision =
  | {
      readonly ok: true
      readonly action: 'unarchive'
      readonly threadId: string
      readonly workspaceId: string
      readonly nextLifecycleState: 'active'
      readonly environmentId: string | null
      readonly preservesHistory: true
      readonly preservesArtifacts: true
      readonly autoResumesExecution: false
      readonly mutatesLinkedTask: false
      readonly linkedTaskId: string | null
    }
  | {
      readonly ok: false
      readonly code: UnarchiveThreadErrorCode
    }

export interface ThreadRetentionPolicyView {
  readonly threadId: string
  readonly lifecycleState: ThreadLifecycleState
  readonly canReadHistory: boolean
  readonly canReadArtifacts: boolean
  readonly canPostMessage: boolean
  readonly canEditSettings: boolean
  readonly canForkFromThread: boolean
  readonly historyRetention: 'preserved' | 'tombstoned'
  readonly artifactRetention: 'preserved' | 'tombstoned'
  readonly linkedTaskImpact: 'none'
}

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function hasArchiveAuthority(actor: ArchiveActor, thread: ArchivableThreadSnapshot): boolean {
  return actor.isWorkspaceAdmin || actor.userId === thread.ownerId
}

export function isThreadLifecycleState(value: unknown): value is ThreadLifecycleState {
  return value === 'active' || value === 'archived' || value === 'deleted'
}

export function requiresSafeStopOnArchive(activity: ThreadExecutionActivity): boolean {
  return ACTIVE_EXECUTION_STATES.has(activity)
}

type LifecycleAccessAction = 'archive' | 'unarchive'
type LifecycleAccessError<Action extends LifecycleAccessAction> =
  | `${Action}_thread_id_required`
  | `${Action}_actor_required`
  | `${Action}_cross_workspace_forbidden`
  | `${Action}_permission_denied`

function validateLifecycleAccess<Action extends LifecycleAccessAction>(
  action: Action,
  actor: ArchiveActor | undefined,
  thread: ArchivableThreadSnapshot | undefined,
): LifecycleAccessError<Action> | null {
  if (!isNonEmptyId(thread?.id)) return `${action}_thread_id_required`
  if (!isNonEmptyId(actor?.userId) || !isNonEmptyId(actor?.workspaceId)) return `${action}_actor_required`
  if (actor.workspaceId !== thread.workspaceId) return `${action}_cross_workspace_forbidden`
  if (!hasArchiveAuthority(actor, thread)) return `${action}_permission_denied`
  return null
}

export function evaluateArchiveThreadRequest(input: ArchiveThreadRequest): ArchiveThreadDecision {
  const accessError = validateLifecycleAccess('archive', input.actor, input.thread)
  if (accessError) return { ok: false, code: accessError }
  if (input.thread.kind === 'bot_home') return { ok: false, code: 'archive_bot_home_forbidden' }
  if (input.thread.lifecycleState === 'deleted') return { ok: false, code: 'archive_thread_deleted' }
  if (input.thread.lifecycleState === 'archived') return { ok: false, code: 'archive_already_archived' }
  if (input.cascadeToTask) return { ok: false, code: 'archive_task_cascade_forbidden' }
  if (input.deleteArtifacts) return { ok: false, code: 'archive_artifact_deletion_forbidden' }
  if (input.purgeHistory) return { ok: false, code: 'archive_history_purge_forbidden' }

  return {
    ok: true,
    action: 'archive',
    threadId: input.thread.id,
    workspaceId: input.thread.workspaceId,
    nextLifecycleState: 'archived',
    stopActiveExecution: requiresSafeStopOnArchive(input.thread.activity),
    preservesHistory: true,
    preservesArtifacts: true,
    preservedArtifactCount: Math.max(0, input.thread.artifactCount),
    readOnlyWhileArchived: true,
    mutatesLinkedTask: false,
    linkedTaskId: input.thread.taskId,
  }
}

export function evaluateUnarchiveThreadRequest(input: UnarchiveThreadRequest): UnarchiveThreadDecision {
  const accessError = validateLifecycleAccess('unarchive', input.actor, input.thread)
  if (accessError) return { ok: false, code: accessError }
  if (input.thread.lifecycleState === 'deleted') return { ok: false, code: 'unarchive_thread_deleted' }
  if (input.thread.lifecycleState !== 'archived') return { ok: false, code: 'unarchive_not_archived' }
  if (input.requestedEnvironmentId !== undefined && input.requestedEnvironmentId !== input.thread.environmentId) {
    return { ok: false, code: 'unarchive_environment_mismatch' }
  }
  if (input.autoResumeExecution) return { ok: false, code: 'unarchive_auto_resume_forbidden' }

  return {
    ok: true,
    action: 'unarchive',
    threadId: input.thread.id,
    workspaceId: input.thread.workspaceId,
    nextLifecycleState: 'active',
    environmentId: input.thread.environmentId,
    preservesHistory: true,
    preservesArtifacts: true,
    autoResumesExecution: false,
    mutatesLinkedTask: false,
    linkedTaskId: input.thread.taskId,
  }
}

export function evaluateThreadRetentionPolicy(thread: Pick<ArchivableThreadSnapshot, 'id' | 'lifecycleState'>): ThreadRetentionPolicyView {
  if (thread.lifecycleState === 'deleted') {
    return {
      threadId: thread.id,
      lifecycleState: 'deleted',
      canReadHistory: false,
      canReadArtifacts: false,
      canPostMessage: false,
      canEditSettings: false,
      canForkFromThread: false,
      historyRetention: 'tombstoned',
      artifactRetention: 'tombstoned',
      linkedTaskImpact: 'none',
    }
  }

  const archived = thread.lifecycleState === 'archived'
  return {
    threadId: thread.id,
    lifecycleState: thread.lifecycleState,
    canReadHistory: true,
    canReadArtifacts: true,
    canPostMessage: !archived,
    canEditSettings: !archived,
    canForkFromThread: true,
    historyRetention: 'preserved',
    artifactRetention: 'preserved',
    linkedTaskImpact: 'none',
  }
}
