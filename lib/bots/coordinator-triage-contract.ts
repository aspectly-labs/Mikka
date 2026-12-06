/**
 * Coordinator (`environmentId = null`) triage & dispatch pure contract
 * (#4072, ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Rules enforced fail-closed:
 * 1. Coordinator is the workspace-level general assistant (`isCoordinator: true`,
 *    `environmentId: null`).
 * 2. General Q&A stays inside Coordinator's own `bot_home` Thread (`answer_in_home_thread`)
 *    without creating unnecessary Threads or Tasks (`createsTask: false`, `createsThread: false`).
 * 3. Environment-bound work routes to a live standard Bot in the SAME workspace bound to that
 *    exact `Environment` (`dispatch_to_environment_bot`), or creates a standalone Environment-bound
 *    work Thread (`create_standalone_environment_thread`, `botId: null`) that can later be moved
 *    into any Bot of that same Environment.
 * 4. Triage NEVER implicitly creates a `Task` (`createsTask: false`) and NEVER leaks or routes
 *    to a Bot or Environment from another workspace.
 */

export const TRIAGE_ACTIONS = [
  'answer_in_home_thread',
  'dispatch_to_environment_bot',
  'create_standalone_environment_thread',
] as const
export type TriageAction = (typeof TRIAGE_ACTIONS)[number]

export type CoordinatorTriageErrorCode =
  | 'triage_requires_coordinator'
  | 'coordinator_environment_must_be_null'
  | 'implicit_task_creation_forbidden'
  | 'cross_workspace_environment_forbidden'
  | 'target_environment_archived'
  | 'cross_workspace_bot_forbidden'
  | 'target_bot_archived'
  | 'bot_environment_mismatch'
  | 'target_bot_not_found'

export class CoordinatorTriageError extends Error {
  readonly code: CoordinatorTriageErrorCode
  constructor(code: CoordinatorTriageErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'CoordinatorTriageError'
    this.code = code
  }
}

export interface CoordinatorIdentity {
  id: string
  workspaceId: string
  isCoordinator: boolean
  environmentId: string | null
}

export interface TriageEnvironmentCandidate {
  id: string
  workspaceId: string
  archivedAt: string | null
}

export interface TriageBotCandidate {
  id: string
  workspaceId: string
  name: string
  isCoordinator: boolean
  environmentId: string | null
  archivedAt: string | null
}

export interface CoordinatorTriageInput {
  coordinator: CoordinatorIdentity
  targetEnvironment: TriageEnvironmentCandidate | null
  requestedBotId?: string | null
  availableBots: readonly TriageBotCandidate[]
  /** Explicitly rejected when true: Coordinator triage is Thread-first and never creates Tasks implicitly. */
  createImplicitTask?: boolean
}

export interface CoordinatorTriageDecision {
  action: TriageAction
  workspaceId: string
  targetBotId: string | null
  targetEnvironmentId: string | null
  createsThread: boolean
  createsTask: false
  threadKind: 'bot_home' | 'work'
}

function compareBotsStable(a: TriageBotCandidate, b: TriageBotCandidate): number {
  const byName = a.name.localeCompare(b.name, 'en')
  return byName !== 0 ? byName : a.id.localeCompare(b.id, 'en')
}

/**
 * Evaluates how Coordinator should handle an incoming request in its workspace.
 */
export function evaluateCoordinatorTriage(input: CoordinatorTriageInput): CoordinatorTriageDecision {
  const { coordinator, targetEnvironment } = input

  if (!coordinator.isCoordinator) {
    throw new CoordinatorTriageError('triage_requires_coordinator')
  }
  if (coordinator.environmentId !== null) {
    throw new CoordinatorTriageError('coordinator_environment_must_be_null')
  }
  if (input.createImplicitTask === true) {
    throw new CoordinatorTriageError('implicit_task_creation_forbidden')
  }

  // General Q&A with no target Environment stays in Coordinator's bot_home Thread.
  if (targetEnvironment === null) {
    if (input.requestedBotId && input.requestedBotId !== coordinator.id) {
      const requested = input.availableBots.find(bot => bot.id === input.requestedBotId)
      if (!requested) throw new CoordinatorTriageError('target_bot_not_found')
      if (requested.workspaceId !== coordinator.workspaceId) {
        throw new CoordinatorTriageError('cross_workspace_bot_forbidden')
      }
      if (requested.environmentId !== null) {
        throw new CoordinatorTriageError('bot_environment_mismatch')
      }
    }
    return {
      action: 'answer_in_home_thread',
      workspaceId: coordinator.workspaceId,
      targetBotId: coordinator.id,
      targetEnvironmentId: null,
      createsThread: false,
      createsTask: false,
      threadKind: 'bot_home',
    }
  }

  if (targetEnvironment.workspaceId !== coordinator.workspaceId) {
    throw new CoordinatorTriageError('cross_workspace_environment_forbidden')
  }
  if (targetEnvironment.archivedAt !== null) {
    throw new CoordinatorTriageError('target_environment_archived')
  }

  // Explicit Bot requested by caller: validate strictly (same workspace, live, matching Environment).
  if (input.requestedBotId !== undefined && input.requestedBotId !== null) {
    const requested = input.availableBots.find(bot => bot.id === input.requestedBotId)
    if (!requested) {
      throw new CoordinatorTriageError('target_bot_not_found')
    }
    if (requested.workspaceId !== coordinator.workspaceId) {
      throw new CoordinatorTriageError('cross_workspace_bot_forbidden')
    }
    if (requested.archivedAt !== null) {
      throw new CoordinatorTriageError('target_bot_archived')
    }
    if (requested.isCoordinator || requested.environmentId !== targetEnvironment.id) {
      throw new CoordinatorTriageError('bot_environment_mismatch')
    }
    return {
      action: 'dispatch_to_environment_bot',
      workspaceId: coordinator.workspaceId,
      targetBotId: requested.id,
      targetEnvironmentId: targetEnvironment.id,
      createsThread: true,
      createsTask: false,
      threadKind: 'work',
    }
  }

  // No explicit Bot requested: pick deterministic same-workspace, same-Environment standard Bot if present.
  const eligible = input.availableBots
    .filter(
      bot =>
        bot.workspaceId === coordinator.workspaceId &&
        !bot.isCoordinator &&
        bot.archivedAt === null &&
        bot.environmentId === targetEnvironment.id,
    )
    .slice()
    .sort(compareBotsStable)

  if (eligible.length > 0) {
    return {
      action: 'dispatch_to_environment_bot',
      workspaceId: coordinator.workspaceId,
      targetBotId: eligible[0]!.id,
      targetEnvironmentId: targetEnvironment.id,
      createsThread: true,
      createsTask: false,
      threadKind: 'work',
    }
  }

  // Otherwise create a standalone Environment-bound work Thread (can be moved to a matching Bot later).
  return {
    action: 'create_standalone_environment_thread',
    workspaceId: coordinator.workspaceId,
    targetBotId: null,
    targetEnvironmentId: targetEnvironment.id,
    createsThread: true,
    createsTask: false,
    threadKind: 'work',
  }
}
