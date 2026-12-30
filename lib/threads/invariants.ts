/**
 * Pure domain invariants for the Thread-first architecture
 * (ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Creation is checked before insert. PostgreSQL owns updates and verifies
 * the binding under a row lock in mikka_enforce_threads_invariants.
 */

import type { ThreadKind } from '../db/schema'

type ThreadInvariantCode =
  | 'bot_home_requires_bot'
  | 'thread_workspace_mismatch'
  | 'thread_environment_mismatch'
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
  workspaceId: string
  environmentId: string | null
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

  if (input.bot.environmentId === null) {
    throw new ThreadInvariantError('standard_bot_requires_environment')
  }

  if (input.bot.workspaceId !== input.workspaceId) {
    throw new ThreadInvariantError('thread_workspace_mismatch')
  }
  if (input.environmentId !== input.bot.environmentId) {
    throw new ThreadInvariantError('thread_environment_mismatch')
  }
}
