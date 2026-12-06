/**
 * Canonical Task <-> Thread independent lifecycle policy (#4072 Slice 4,
 * ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Mikka is Thread-first (not Task-first):
 * - A `Thread` exists independently and owns its chat & execution history.
 * - A `Task` (`issue`) is an optional planning/board item linked to Thread(s).
 * - Deleting, archiving, or unlinking a `Task` MUST NEVER cascade-delete a
 *   linked `Thread`, wipe its chat/execution history, or mutate its immutable
 *   `Environment` or managing `Bot`.
 *
 * Note: The underlying `agent_runs."issueId"` foreign key transitions from
 * `ON DELETE CASCADE` to `ON DELETE SET NULL` in the follow-up schema migration
 * after `#4071` merges. This module locks the application-layer contract today.
 */

export const TASK_LIFECYCLE_MUTATIONS = [
  'delete_task',
  'archive_task',
  'unlink_task',
  'restore_task',
] as const
export type TaskLifecycleMutation = (typeof TASK_LIFECYCLE_MUTATIONS)[number]

export type ThreadLifecyclePolicyErrorCode =
  | 'task_mutation_cannot_delete_thread'
  | 'task_mutation_cannot_clear_thread_history'
  | 'task_mutation_cannot_mutate_thread_environment'
  | 'bot_home_cannot_bind_task'

export class ThreadLifecyclePolicyError extends Error {
  readonly code: ThreadLifecyclePolicyErrorCode
  constructor(code: ThreadLifecyclePolicyErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'ThreadLifecyclePolicyError'
    this.code = code
  }
}

export interface ThreadLifecycleSnapshot {
  id: string
  workspaceId: string
  kind: 'work' | 'bot_home'
  botId: string | null
  environmentId: string | null
  issueId: string | null
  archivedAt: string | null
  messageCount: number
  runIds: readonly string[]
}

export interface TaskMutationThreadEffect {
  mutation: TaskLifecycleMutation
  threadId: string
  deleteThread: false
  clearHistory: false
  archiveThread: false
  preserveIndependentExecution: true
  nextIssueId: string | null
  nextEnvironmentId: string | null
  nextBotId: string | null
}

export interface ProposedThreadLifecyclePlan {
  mutation: TaskLifecycleMutation
  thread: Pick<ThreadLifecycleSnapshot, 'id' | 'kind' | 'environmentId'>
  deleteThread: boolean
  clearHistory: boolean
  nextEnvironmentId: string | null
  nextIssueId?: string | null
}

/**
 * Fail-closed guard verifying that a Task lifecycle mutation plan preserves
 * every linked Thread's existence, chat/execution history, and immutable Environment.
 */
export function assertTaskMutationPreservesThreads(plan: ProposedThreadLifecyclePlan): void {
  if (plan.deleteThread) {
    throw new ThreadLifecyclePolicyError('task_mutation_cannot_delete_thread')
  }
  if (plan.clearHistory) {
    throw new ThreadLifecyclePolicyError('task_mutation_cannot_clear_thread_history')
  }
  if (plan.nextEnvironmentId !== plan.thread.environmentId) {
    throw new ThreadLifecyclePolicyError('task_mutation_cannot_mutate_thread_environment')
  }
  if (plan.thread.kind === 'bot_home' && plan.nextIssueId) {
    throw new ThreadLifecyclePolicyError('bot_home_cannot_bind_task')
  }
}

/**
 * Evaluates the canonical effect of a Task lifecycle mutation on a linked Thread.
 *
 * - `delete_task` / `unlink_task`: detaches `issueId` (`null`) while preserving
 *   the Thread, its history, its immutable `environmentId`, and its managing `botId`.
 * - `archive_task` / `restore_task`: keeps the Thread active and untouched.
 */
export function evaluateTaskMutationThreadEffect(
  mutation: TaskLifecycleMutation,
  thread: ThreadLifecycleSnapshot,
): TaskMutationThreadEffect {
  const detachesTask = mutation === 'delete_task' || mutation === 'unlink_task'
  const nextIssueId = detachesTask ? null : thread.issueId

  assertTaskMutationPreservesThreads({
    mutation,
    thread,
    deleteThread: false,
    clearHistory: false,
    nextEnvironmentId: thread.environmentId,
    nextIssueId,
  })

  return {
    mutation,
    threadId: thread.id,
    deleteThread: false,
    clearHistory: false,
    archiveThread: false,
    preserveIndependentExecution: true,
    nextIssueId,
    nextEnvironmentId: thread.environmentId,
    nextBotId: thread.botId,
  }
}

/**
 * Applies a Task lifecycle mutation to a Thread snapshot, proving that the
 * Thread survives with identical identity, history, Bot ownership, and Environment.
 */
export function applyTaskMutationToThread(
  mutation: TaskLifecycleMutation,
  thread: ThreadLifecycleSnapshot,
): ThreadLifecycleSnapshot {
  const effect = evaluateTaskMutationThreadEffect(mutation, thread)
  return {
    ...thread,
    issueId: effect.nextIssueId,
    environmentId: effect.nextEnvironmentId,
    botId: effect.nextBotId,
    runIds: [...thread.runIds],
  }
}
