/**
 * Canonical Thread Reparenting domain contract (ADR 2026-12-06-1325, #4073).
 *
 * Rules:
 * - Standard Bots bind rigidly to one Environment; Coordinator has environmentId = null.
 * - A Thread's Environment is strictly immutable once created.
 * - Work threads may transfer between Bots of the exact same Environment, detach to
 *   standalone (`botId = null`), or attach from standalone to a Bot of the same Environment.
 * - `bot_home` primary chat threads, `group_chat` threads, and `subagent` threads are
 *   never reparentable.
 * - Environment-bound threads may never attach to Coordinator (`environmentId = null`).
 * - Security red line (ADR 2026-11-27-1700, ADR 2026-11-27-1740): reparenting updates
 *   management ownership (`botId`) only and NEVER transfers personal MCP credentials or
 *   personal API keys.
 */

export const THREAD_REPARENT_CREDENTIAL_POLICY = Object.freeze({
  transfersPersonalMcp: false,
  transfersPersonalApiKeys: false,
  preservesThreadEnvironment: true,
  preservesThreadHistory: true,
  preservesMachineAndModel: true,
} as const)

export type ThreadReparentCredentialPolicy = typeof THREAD_REPARENT_CREDENTIAL_POLICY

export type ThreadReparentRejectionCode =
  | 'threadOwnerRequired'
  | 'workspaceMismatch'
  | 'botHomeThreadNotReparentable'
  | 'threadKindNotReparentable'
  | 'targetBotUnavailable'
  | 'coordinatorEnvironmentMismatch'
  | 'environmentMismatch'

export type ReparentableThreadDescriptor = {
  id: string
  ownerId: string
  workspaceId: string | null
  kind: string
  threadRelation: string | null
  currentBotId: string | null
  environmentId: string | null
}

export type ReparentTargetBotDescriptor = {
  id: string
  workspaceId: string
  ownerId: string | null
  environmentId: string | null
  isCoordinator?: boolean
  archivedAt: Date | string | null
}

export type ThreadReparentDecision =
  | {
    allowed: true
    changed: boolean
    previousBotId: string | null
    nextBotId: string | null
    environmentId: string | null
    credentialPolicy: ThreadReparentCredentialPolicy
  }
  | {
    allowed: false
    code: ThreadReparentRejectionCode
  }

export function evaluateThreadReparent(input: {
  actorUserId: string
  actorWorkspaceId: string
  thread: ReparentableThreadDescriptor
  targetBot: ReparentTargetBotDescriptor | null
}): ThreadReparentDecision {
  const { actorUserId, actorWorkspaceId, thread, targetBot } = input

  if (thread.ownerId !== actorUserId) {
    return { allowed: false, code: 'threadOwnerRequired' }
  }
  if (!thread.workspaceId || thread.workspaceId !== actorWorkspaceId) {
    return { allowed: false, code: 'workspaceMismatch' }
  }
  if (thread.kind === 'bot_home') {
    return { allowed: false, code: 'botHomeThreadNotReparentable' }
  }
  if (thread.kind === 'group_chat' || thread.threadRelation === 'subagent') {
    return { allowed: false, code: 'threadKindNotReparentable' }
  }

  // Detach to standalone thread (`botId = null`): preserves immutable environmentId and history.
  if (targetBot === null) {
    return {
      allowed: true,
      changed: thread.currentBotId !== null,
      previousBotId: thread.currentBotId,
      nextBotId: null,
      environmentId: thread.environmentId,
      credentialPolicy: THREAD_REPARENT_CREDENTIAL_POLICY,
    }
  }

  if (targetBot.archivedAt !== null || targetBot.ownerId === null) {
    return { allowed: false, code: 'targetBotUnavailable' }
  }
  if (targetBot.workspaceId !== actorWorkspaceId) {
    return { allowed: false, code: 'workspaceMismatch' }
  }

  const targetIsCoordinator = targetBot.isCoordinator === true || targetBot.environmentId === null
  if (targetIsCoordinator) {
    if (thread.environmentId !== null) {
      return { allowed: false, code: 'coordinatorEnvironmentMismatch' }
    }
    return {
      allowed: true,
      changed: thread.currentBotId !== targetBot.id,
      previousBotId: thread.currentBotId,
      nextBotId: targetBot.id,
      environmentId: null,
      credentialPolicy: THREAD_REPARENT_CREDENTIAL_POLICY,
    }
  }

  if (thread.environmentId !== targetBot.environmentId) {
    return { allowed: false, code: 'environmentMismatch' }
  }

  return {
    allowed: true,
    changed: thread.currentBotId !== targetBot.id,
    previousBotId: thread.currentBotId,
    nextBotId: targetBot.id,
    environmentId: thread.environmentId,
    credentialPolicy: THREAD_REPARENT_CREDENTIAL_POLICY,
  }
}
