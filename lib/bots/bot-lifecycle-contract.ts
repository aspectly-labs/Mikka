/**
 * Pure lifecycle contract for Bot create / archive / restore / delete
 * (#4072, #4066, ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Key invariants:
 * - Coordinator (`isCoordinator: true`, `environmentId: null`) cannot be archived or deleted.
 * - Deleting a standard Bot cascades ONLY its `kind = 'bot_home'` primary chat thread.
 * - All `kind = 'work'` Threads owned by a deleted Bot survive intact as standalone
 *   (`botId = null`) with identical `id`, immutable `environmentId`, `issueId`, and history.
 * - Deleting or archiving a Bot NEVER cascade-deletes linked Tasks (`issues`) or Artifacts.
 */

export const BOT_LIFECYCLE_ACTIONS = ['create', 'archive', 'restore', 'delete'] as const
export type BotLifecycleAction = (typeof BOT_LIFECYCLE_ACTIONS)[number]

export type BotLifecycleErrorCode =
  | 'coordinator_cannot_be_archived'
  | 'coordinator_cannot_be_deleted'
  | 'bot_already_archived'
  | 'bot_not_archived'
  | 'bot_environment_archived'
  | 'cross_workspace_thread_forbidden'
  | 'bot_delete_cannot_cascade_work_thread'
  | 'bot_delete_cannot_cascade_task'
  | 'bot_delete_cannot_cascade_artifact'

export class BotLifecycleError extends Error {
  readonly code: BotLifecycleErrorCode
  constructor(code: BotLifecycleErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'BotLifecycleError'
    this.code = code
  }
}

export interface BotLifecycleSubject {
  id: string
  workspaceId: string
  isCoordinator: boolean
  environmentId: string | null
  environmentArchived: boolean
  archivedAt: string | null
}

export interface BotOwnedThreadRef {
  id: string
  workspaceId: string
  kind: 'work' | 'bot_home'
  botId: string | null
  environmentId: string | null
  issueId: string | null
  artifactIds: readonly string[]
}

export interface BotDeletionPlan {
  botId: string
  workspaceId: string
  /** Only `kind = 'bot_home'` threads cascade-delete with the Bot. */
  cascadeDeleteHomeThreadIds: string[]
  /** Every `kind = 'work'` thread survives as standalone (`botId: null`, immutable `environmentId`). */
  detachedWorkThreads: Array<{
    threadId: string
    nextBotId: null
    preservedEnvironmentId: string | null
    preservedIssueId: string | null
  }>
  preservedTaskIds: string[]
  preservedArtifactIds: string[]
  deletedWorkThreadCount: 0
  deletedTaskCount: 0
  deletedArtifactCount: 0
}

export interface BotArchivePlan {
  botId: string
  workspaceId: string
  action: 'archive' | 'restore'
  nextArchived: boolean
  preservedEnvironmentId: string | null
  cascadeDeletedThreads: 0
  cascadeDeletedTasks: 0
  cascadeDeletedArtifacts: 0
}

/**
 * Evaluates archiving or restoring a Bot without deleting any Threads, Tasks, or Artifacts.
 */
export function evaluateBotArchivePlan(
  bot: BotLifecycleSubject,
  action: 'archive' | 'restore',
): BotArchivePlan {
  if (bot.isCoordinator) {
    throw new BotLifecycleError('coordinator_cannot_be_archived')
  }
  if (action === 'archive' && bot.archivedAt !== null) {
    throw new BotLifecycleError('bot_already_archived')
  }
  if (action === 'restore') {
    if (bot.archivedAt === null) {
      throw new BotLifecycleError('bot_not_archived')
    }
    if (bot.environmentArchived) {
      throw new BotLifecycleError('bot_environment_archived')
    }
  }
  return {
    botId: bot.id,
    workspaceId: bot.workspaceId,
    action,
    nextArchived: action === 'archive',
    preservedEnvironmentId: bot.environmentId,
    cascadeDeletedThreads: 0,
    cascadeDeletedTasks: 0,
    cascadeDeletedArtifacts: 0,
  }
}

/**
 * Evaluates deleting a Bot: cascades ONLY its `bot_home` thread, detaches all `work` threads
 * to standalone (`botId = null`) preserving their immutable `environmentId`, and preserves
 * all linked Tasks and Artifacts.
 */
export function evaluateBotDeletionPlan(
  bot: BotLifecycleSubject,
  ownedThreads: readonly BotOwnedThreadRef[],
): BotDeletionPlan {
  if (bot.isCoordinator) {
    throw new BotLifecycleError('coordinator_cannot_be_deleted')
  }

  const cascadeDeleteHomeThreadIds: string[] = []
  const detachedWorkThreads: BotDeletionPlan['detachedWorkThreads'] = []
  const preservedTasks = new Set<string>()
  const preservedArtifacts = new Set<string>()

  for (const thread of ownedThreads) {
    if (thread.workspaceId !== bot.workspaceId) {
      throw new BotLifecycleError('cross_workspace_thread_forbidden')
    }
    if (thread.botId !== bot.id) continue

    for (const artifactId of thread.artifactIds) {
      preservedArtifacts.add(artifactId)
    }
    if (thread.issueId !== null) {
      preservedTasks.add(thread.issueId)
    }

    if (thread.kind === 'bot_home') {
      cascadeDeleteHomeThreadIds.push(thread.id)
    } else {
      detachedWorkThreads.push({
        threadId: thread.id,
        nextBotId: null,
        preservedEnvironmentId: thread.environmentId,
        preservedIssueId: thread.issueId,
      })
    }
  }

  cascadeDeleteHomeThreadIds.sort((a, b) => a.localeCompare(b, 'en'))
  detachedWorkThreads.sort((a, b) => a.threadId.localeCompare(b.threadId, 'en'))

  return {
    botId: bot.id,
    workspaceId: bot.workspaceId,
    cascadeDeleteHomeThreadIds,
    detachedWorkThreads,
    preservedTaskIds: [...preservedTasks].sort((a, b) => a.localeCompare(b, 'en')),
    preservedArtifactIds: [...preservedArtifacts].sort((a, b) => a.localeCompare(b, 'en')),
    deletedWorkThreadCount: 0,
    deletedTaskCount: 0,
    deletedArtifactCount: 0,
  }
}

/**
 * Fail-closed assertion preventing any caller from cascading Bot deletion onto
 * `work` Threads, Tasks, or Artifacts.
 */
export function assertBotDeletePreservesWork(proposed: {
  deletedWorkThreadIds: readonly string[]
  deletedTaskIds: readonly string[]
  deletedArtifactIds: readonly string[]
}): void {
  if (proposed.deletedWorkThreadIds.length > 0) {
    throw new BotLifecycleError('bot_delete_cannot_cascade_work_thread')
  }
  if (proposed.deletedTaskIds.length > 0) {
    throw new BotLifecycleError('bot_delete_cannot_cascade_task')
  }
  if (proposed.deletedArtifactIds.length > 0) {
    throw new BotLifecycleError('bot_delete_cannot_cascade_artifact')
  }
}
