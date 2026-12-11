/**
 * Service-layer hard guard for rigid Bot <-> Environment 1:1 binding (#4072 Slice 7,
 * A01/A04, ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Rules enforced fail-closed:
 * 1. Standard Bot creation MUST bind to exactly one live, shared (`scope = 'workspace'`),
 *    non-archived Environment in the same workspace (`bot_environment_required`,
 *    `bot_environment_workspace_mismatch`, `bot_environment_unavailable`).
 * 2. Default workspace `Coordinator` MUST have `environmentId = null`
 *    (`coordinator_environment_must_be_null`).
 * 3. Rebinding a Bot's Environment while active/running or after binding is forbidden
 *    (`bot_environment_rebind_forbidden_while_active`, `bot_environment_immutable`,
 *    `coordinator_environment_must_be_null`). A legacy pre-migration standard Bot with
 *    `currentEnvironmentId = null` and zero active runs/threads may complete a one-time
 *    initial bind; once bound, its Environment is immutable.
 */

export const BOT_ROLES = ['standard', 'coordinator'] as const
export type BotRole = (typeof BOT_ROLES)[number]

export type BotEnvironmentGuardErrorCode =
  | 'bot_environment_required'
  | 'coordinator_environment_must_be_null'
  | 'bot_environment_workspace_mismatch'
  | 'bot_environment_unavailable'
  | 'bot_environment_rebind_forbidden_while_active'
  | 'bot_environment_immutable'

export class BotEnvironmentGuardError extends Error {
  readonly code: BotEnvironmentGuardErrorCode
  constructor(code: BotEnvironmentGuardErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'BotEnvironmentGuardError'
    this.code = code
  }
}

export interface EnvironmentBindingCandidate {
  id: string
  workspaceId: string
  scope: 'workspace' | 'personal'
  archivedAt: Date | string | null
}

export interface BotCreationBindingInput {
  workspaceId: string
  role: BotRole
  environmentId: string | null
  environment: EnvironmentBindingCandidate | null
}

export interface BotRebindInput {
  botId: string
  workspaceId: string
  role: BotRole
  currentEnvironmentId: string | null
  nextEnvironmentId: string | null
  nextEnvironment: EnvironmentBindingCandidate | null
  /** Active (queued/running/waiting) executions owned by this Bot. */
  activeRunCount: number
  /** Existing Threads bound to this Bot (work or bot_home). */
  boundThreadCount: number
}

export interface BotBindingDecision {
  allowed: true
  role: BotRole
  environmentId: string | null
  /** True only when a legacy pre-migration standard Bot completes its one-time initial bind. */
  initialBackfillBind: boolean
}

function assertUsableWorkspaceEnvironment(
  workspaceId: string,
  environmentId: string,
  candidate: EnvironmentBindingCandidate | null,
): void {
  if (!candidate || candidate.id !== environmentId) {
    throw new BotEnvironmentGuardError('bot_environment_unavailable')
  }
  if (candidate.workspaceId !== workspaceId) {
    throw new BotEnvironmentGuardError('bot_environment_workspace_mismatch')
  }
  if (candidate.scope !== 'workspace' || candidate.archivedAt !== null) {
    throw new BotEnvironmentGuardError('bot_environment_unavailable')
  }
}

/**
 * Validates Bot creation against the rigid Bot <-> Environment binding contract.
 */
export function assertBotCreationEnvironmentBinding(input: BotCreationBindingInput): BotBindingDecision {
  if (input.role === 'coordinator') {
    if (input.environmentId !== null || input.environment !== null) {
      throw new BotEnvironmentGuardError('coordinator_environment_must_be_null')
    }
    return { allowed: true, role: 'coordinator', environmentId: null, initialBackfillBind: false }
  }

  if (input.environmentId === null) {
    throw new BotEnvironmentGuardError('bot_environment_required')
  }
  assertUsableWorkspaceEnvironment(input.workspaceId, input.environmentId, input.environment)
  return {
    allowed: true,
    role: 'standard',
    environmentId: input.environmentId,
    initialBackfillBind: false,
  }
}

/**
 * Validates any update touching `bots.environmentId`.
 *
 * - No-op updates (`nextEnvironmentId === currentEnvironmentId`) are allowed if
 *   still consistent with role (Coordinator must stay `null`; standard must stay non-null
 *   once bound).
 * - Coordinator can NEVER be assigned a non-null Environment.
 * - Any Bot with `activeRunCount > 0` or `boundThreadCount > 0` can NEVER rebind.
 * - A standard Bot that already has `currentEnvironmentId !== null` can NEVER change
 *   its Environment (`bot_environment_immutable`).
 * - Only a legacy pre-migration standard Bot (`currentEnvironmentId === null`,
 *   `activeRunCount === 0`, `boundThreadCount === 0`) may perform a one-time initial bind
 *   to a live shared workspace Environment.
 */
export function assertBotEnvironmentRebind(input: BotRebindInput): BotBindingDecision {
  if (input.role === 'coordinator') {
    if (input.nextEnvironmentId !== null || input.nextEnvironment !== null) {
      throw new BotEnvironmentGuardError('coordinator_environment_must_be_null')
    }
    return { allowed: true, role: 'coordinator', environmentId: null, initialBackfillBind: false }
  }

  if (input.nextEnvironmentId === input.currentEnvironmentId) {
    if (input.currentEnvironmentId === null) {
      throw new BotEnvironmentGuardError('bot_environment_required')
    }
    return {
      allowed: true,
      role: 'standard',
      environmentId: input.currentEnvironmentId,
      initialBackfillBind: false,
    }
  }

  if (input.activeRunCount > 0 || input.boundThreadCount > 0) {
    throw new BotEnvironmentGuardError('bot_environment_rebind_forbidden_while_active')
  }

  if (input.currentEnvironmentId !== null) {
    throw new BotEnvironmentGuardError('bot_environment_immutable')
  }

  if (input.nextEnvironmentId === null) {
    throw new BotEnvironmentGuardError('bot_environment_required')
  }

  assertUsableWorkspaceEnvironment(input.workspaceId, input.nextEnvironmentId, input.nextEnvironment)
  return {
    allowed: true,
    role: 'standard',
    environmentId: input.nextEnvironmentId,
    initialBackfillBind: true,
  }
}
