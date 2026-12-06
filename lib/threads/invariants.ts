/**
 * Pure domain invariants for the Thread-first architecture
 * (ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Mirrored at the PostgreSQL layer by triggers in
 * `drizzle/20261206190808_thread_first_additive_schema.sql`.
 */

export const THREAD_KINDS = ['work', 'bot_home'] as const
export type ThreadKind = (typeof THREAD_KINDS)[number]

export type ThreadInvariantCode =
  | 'bot_home_requires_bot'
  | 'bot_home_not_reparentable'
  | 'thread_environment_immutable'
  | 'thread_kind_immutable'
  | 'thread_workspace_mismatch'
  | 'thread_environment_mismatch'
  | 'coordinator_environment_must_be_null'
  | 'standard_bot_requires_environment'

export class ThreadInvariantError extends Error {
  readonly code: ThreadInvariantCode
  constructor(code: ThreadInvariantCode, message?: string) {
    super(message ?? code)
    this.name = 'ThreadInvariantError'
    this.code = code
  }
}

export interface BotBindingTarget {
  id: string
  workspaceId: string
  environmentId: string | null
  isCoordinator: boolean
}

export interface ThreadInvariantSubject {
  workspaceId: string
  kind: ThreadKind
  botId: string | null
  environmentId: string | null
}

/**
 * Standard Bots bind rigidly to one non-null Environment at creation;
 * the default workspace Coordinator MUST have `environmentId = null`.
 */
export function assertBotEnvironmentBinding(bot: Pick<BotBindingTarget, 'isCoordinator' | 'environmentId'>): void {
  if (bot.isCoordinator && bot.environmentId !== null) {
    throw new ThreadInvariantError('coordinator_environment_must_be_null')
  }
  if (!bot.isCoordinator && bot.environmentId === null) {
    throw new ThreadInvariantError('standard_bot_requires_environment')
  }
}

/**
 * Validates creating a new Thread (either `work` or `bot_home`).
 */
export function assertThreadCreation(input: {
  workspaceId: string
  kind: ThreadKind
  environmentId: string | null
  bot: BotBindingTarget | null
}): void {
  if (input.kind === 'bot_home' && !input.bot) {
    throw new ThreadInvariantError('bot_home_requires_bot')
  }
  if (!input.bot) return

  assertBotEnvironmentBinding(input.bot)

  if (input.bot.workspaceId !== input.workspaceId) {
    throw new ThreadInvariantError('thread_workspace_mismatch')
  }
  if (input.bot.isCoordinator) {
    if (input.environmentId !== null) {
      throw new ThreadInvariantError('coordinator_environment_must_be_null')
    }
    return
  }
  if (input.environmentId !== input.bot.environmentId) {
    throw new ThreadInvariantError('thread_environment_mismatch')
  }
}

/**
 * A Thread's `environment_id` is strictly immutable once created.
 */
export function assertThreadEnvironmentUpdate(
  currentEnvironmentId: string | null,
  nextEnvironmentId: string | null,
): void {
  if (currentEnvironmentId !== nextEnvironmentId) {
    throw new ThreadInvariantError('thread_environment_immutable')
  }
}

/**
 * Validates reparenting a Thread to `targetBot` (or `null` to make it standalone).
 *
 * Matrix (ADR 2026-12-06-1325):
 * - `bot_home`: NEVER reparentable (neither to another Bot nor to standalone).
 * - `work` → `null` (detach to standalone): ALWAYS allowed (preserves `environmentId`).
 * - `work` → `targetBot`: allowed ONLY when `targetBot` is in the same workspace AND
 *   has the exact same `environmentId` (including `null` for Coordinator + non-repo thread).
 */
export function assertThreadReparenting(input: {
  thread: ThreadInvariantSubject
  targetBot: BotBindingTarget | null
}): void {
  const { thread, targetBot } = input
  if (thread.kind === 'bot_home') {
    throw new ThreadInvariantError('bot_home_not_reparentable')
  }
  if (targetBot === null) return

  assertBotEnvironmentBinding(targetBot)

  if (targetBot.workspaceId !== thread.workspaceId) {
    throw new ThreadInvariantError('thread_workspace_mismatch')
  }
  if (targetBot.isCoordinator) {
    if (thread.environmentId !== null) {
      throw new ThreadInvariantError('coordinator_environment_must_be_null')
    }
    return
  }
  if (thread.environmentId !== targetBot.environmentId) {
    throw new ThreadInvariantError('thread_environment_mismatch')
  }
}
