/**
 * Pure domain contract for Mikka's `Crew` and `Side Chat` collaboration modes
 * and the canonical 5-mode collaboration semantics matrix (ADR 2026-12-06-1325,
 * #4073 Slice 5).
 *
 * All four non-destructive collaboration modes (`crew`, `side_chat`, `fork`,
 * `subagent`) preserve existing work threads and never displace a Task's primary
 * execution thread. Only explicit `replace` stops and replaces an existing
 * primary executor. Ordinary Task anti-duplicate dispatch rules never block
 * explicit collaboration modes.
 */

export const COLLABORATION_MODES = ['crew', 'side_chat', 'fork', 'subagent', 'replace'] as const
export type CollaborationMode = (typeof COLLABORATION_MODES)[number]

export type ThreadRelationKind = 'fork' | 'side' | 'subagent' | null

export interface CollaborationModeSemantics {
  readonly mode: CollaborationMode
  readonly threadRelation: ThreadRelationKind
  readonly runKind: 'group_chat' | 'work_thread' | 'subagent_child'
  readonly preservesParentThread: boolean
  readonly stopsExistingThread: boolean
  readonly displacesPrimaryThread: boolean
  readonly createsTopLevelThread: boolean
  readonly subjectToTaskDeduplication: boolean
  readonly visibleInBudgetLabels: boolean
  readonly allowsPersonalCredentialSharing: false
}

function defineModeSemantics(
  mode: CollaborationMode,
  spec: Omit<CollaborationModeSemantics, 'mode' | 'allowsPersonalCredentialSharing' | 'subjectToTaskDeduplication'>,
): CollaborationModeSemantics {
  return Object.freeze({
    mode,
    ...spec,
    subjectToTaskDeduplication: false,
    allowsPersonalCredentialSharing: false as const,
  })
}

export const COLLABORATION_MODE_SEMANTICS: Readonly<Record<CollaborationMode, CollaborationModeSemantics>> = Object.freeze({
  crew: defineModeSemantics('crew', {
    threadRelation: null,
    runKind: 'group_chat',
    preservesParentThread: true,
    stopsExistingThread: false,
    displacesPrimaryThread: false,
    createsTopLevelThread: true,
    visibleInBudgetLabels: false,
  }),
  side_chat: defineModeSemantics('side_chat', {
    threadRelation: 'side',
    runKind: 'work_thread',
    preservesParentThread: true,
    stopsExistingThread: false,
    displacesPrimaryThread: false,
    createsTopLevelThread: true,
    visibleInBudgetLabels: true,
  }),
  fork: defineModeSemantics('fork', {
    threadRelation: 'fork',
    runKind: 'work_thread',
    preservesParentThread: true,
    stopsExistingThread: false,
    displacesPrimaryThread: false,
    createsTopLevelThread: true,
    visibleInBudgetLabels: true,
  }),
  subagent: defineModeSemantics('subagent', {
    threadRelation: 'subagent',
    runKind: 'subagent_child',
    preservesParentThread: true,
    stopsExistingThread: false,
    displacesPrimaryThread: false,
    createsTopLevelThread: false,
    visibleInBudgetLabels: false,
  }),
  replace: defineModeSemantics('replace', {
    threadRelation: null,
    runKind: 'work_thread',
    preservesParentThread: false,
    stopsExistingThread: true,
    displacesPrimaryThread: true,
    createsTopLevelThread: true,
    visibleInBudgetLabels: true,
  }),
})

export function isCollaborationMode(value: unknown): value is CollaborationMode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(COLLABORATION_MODE_SEMANTICS, value)
}

export function getCollaborationModeSemantics(mode: unknown): CollaborationModeSemantics | null {
  return isCollaborationMode(mode) ? COLLABORATION_MODE_SEMANTICS[mode] : null
}

export function mustPreserveExistingThread(mode: CollaborationMode): boolean {
  return COLLABORATION_MODE_SEMANTICS[mode].preservesParentThread
}

export function canModeDisplacePrimaryThread(mode: CollaborationMode): boolean {
  return COLLABORATION_MODE_SEMANTICS[mode].displacesPrimaryThread
}

export type CrewParticipantKind = 'bot' | 'coordinator' | 'member'

export interface CrewParticipant {
  readonly id: string
  readonly kind: CrewParticipantKind
  readonly workspaceId: string
  /** Standard Bots keep their own immutable Environment; Coordinator and human members have `null`. */
  readonly environmentId: string | null
  readonly active: boolean
}

export interface CrewTurnRequest {
  readonly workspaceId: string
  readonly conversationId: string
  readonly senderId: string
  readonly participants: readonly CrewParticipant[]
  readonly taskId?: string | null
  /** Optional bounded private peer consult target (must be an active distinct Crew participant). */
  readonly privateTo?: string | null
  /** Must never be true: Crew turns never stop or displace any participant's primary Thread. */
  readonly stopPrimaryThreads?: boolean
  /** Must never be true: personal MCP servers and model keys are never shared across Crew members. */
  readonly sharePersonalCredentials?: boolean
}

export type CrewValidationErrorCode =
  | 'crew_workspace_required'
  | 'crew_conversation_required'
  | 'crew_sender_not_member'
  | 'crew_participants_insufficient'
  | 'crew_duplicate_participant'
  | 'crew_cross_workspace_participant'
  | 'crew_coordinator_cannot_bind_environment'
  | 'crew_standard_bot_requires_environment'
  | 'crew_private_target_invalid'
  | 'crew_cannot_stop_primary_threads'
  | 'crew_personal_credentials_not_shareable'

export type CrewTurnValidationResult =
  | {
      readonly ok: true
      readonly mode: 'crew'
      readonly runKind: 'group_chat'
      readonly workspaceId: string
      readonly conversationId: string
      readonly taskId: string | null
      readonly activeParticipantIds: readonly string[]
      readonly visibility: 'public' | 'private_peer'
      readonly privateTo: string | null
      readonly preservesPrimaryThreads: true
      readonly displacesPrimaryThread: false
      readonly subjectToTaskDeduplication: false
    }
  | {
      readonly ok: false
      readonly code: CrewValidationErrorCode
    }

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateCrewTurnRequest(input: CrewTurnRequest): CrewTurnValidationResult {
  if (!isNonEmptyId(input.workspaceId)) return { ok: false, code: 'crew_workspace_required' }
  if (!isNonEmptyId(input.conversationId)) return { ok: false, code: 'crew_conversation_required' }
  if (input.stopPrimaryThreads) return { ok: false, code: 'crew_cannot_stop_primary_threads' }
  if (input.sharePersonalCredentials) return { ok: false, code: 'crew_personal_credentials_not_shareable' }

  const seen = new Set<string>()
  const activeIds: string[] = []

  for (const participant of input.participants) {
    if (!isNonEmptyId(participant.id) || seen.has(participant.id)) {
      return { ok: false, code: 'crew_duplicate_participant' }
    }
    seen.add(participant.id)

    if (participant.workspaceId !== input.workspaceId) {
      return { ok: false, code: 'crew_cross_workspace_participant' }
    }
    if (participant.kind === 'coordinator' && participant.environmentId !== null) {
      return { ok: false, code: 'crew_coordinator_cannot_bind_environment' }
    }
    if (participant.kind === 'bot' && !isNonEmptyId(participant.environmentId)) {
      return { ok: false, code: 'crew_standard_bot_requires_environment' }
    }
    if (participant.active) activeIds.push(participant.id)
  }

  if (activeIds.length < 2) {
    return { ok: false, code: 'crew_participants_insufficient' }
  }
  if (!isNonEmptyId(input.senderId) || !activeIds.includes(input.senderId)) {
    return { ok: false, code: 'crew_sender_not_member' }
  }

  const privateTo = isNonEmptyId(input.privateTo) ? input.privateTo : null
  if (privateTo !== null && (privateTo === input.senderId || !activeIds.includes(privateTo))) {
    return { ok: false, code: 'crew_private_target_invalid' }
  }

  return {
    ok: true,
    mode: 'crew',
    runKind: 'group_chat',
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    taskId: isNonEmptyId(input.taskId) ? input.taskId : null,
    activeParticipantIds: Object.freeze(activeIds),
    visibility: privateTo === null ? 'public' : 'private_peer',
    privateTo,
    preservesPrimaryThreads: true,
    displacesPrimaryThread: false,
    subjectToTaskDeduplication: false,
  }
}

export interface SideChatParentThread {
  readonly id: string
  readonly workspaceId: string
  readonly environmentId: string | null
  readonly taskId: string | null
  readonly botId: string | null
  readonly threadRelation: ThreadRelationKind
  readonly deleted: boolean
}

export interface SideChatSpawnRequest {
  readonly workspaceId: string
  readonly newThreadId: string
  readonly parent: SideChatParentThread
  /** Optional explicit environment request: if provided, must match the parent's immutable Environment. */
  readonly requestedEnvironmentId?: string | null
  /** Must never be true: Side Chat never stops or replaces the parent Thread. */
  readonly stopParentThread?: boolean
  /** Must never be true: Side Chat can never become a Bot's `bot_home` thread. */
  readonly markAsBotHome?: boolean
}

export type SideChatValidationErrorCode =
  | 'side_chat_workspace_required'
  | 'side_chat_thread_id_required'
  | 'side_chat_parent_required'
  | 'side_chat_self_parent_forbidden'
  | 'side_chat_parent_deleted'
  | 'side_chat_cross_workspace_forbidden'
  | 'side_chat_subagent_parent_forbidden'
  | 'side_chat_environment_mismatch'
  | 'side_chat_cannot_stop_parent'
  | 'side_chat_cannot_be_bot_home'

export type SideChatSpawnValidationResult =
  | {
      readonly ok: true
      readonly mode: 'side_chat'
      readonly threadRelation: 'side'
      readonly workspaceId: string
      readonly newThreadId: string
      readonly parentThreadId: string
      readonly environmentId: string | null
      readonly taskId: string | null
      readonly botId: string | null
      readonly preservesParentThread: true
      readonly displacesPrimaryThread: false
      readonly subjectToTaskDeduplication: false
      readonly visibleInBudgetLabels: true
    }
  | {
      readonly ok: false
      readonly code: SideChatValidationErrorCode
    }

export function validateSideChatSpawnRequest(input: SideChatSpawnRequest): SideChatSpawnValidationResult {
  if (!isNonEmptyId(input.workspaceId)) return { ok: false, code: 'side_chat_workspace_required' }
  if (!isNonEmptyId(input.newThreadId)) return { ok: false, code: 'side_chat_thread_id_required' }
  if (!isNonEmptyId(input.parent?.id)) return { ok: false, code: 'side_chat_parent_required' }
  if (input.newThreadId === input.parent.id) return { ok: false, code: 'side_chat_self_parent_forbidden' }
  if (input.parent.deleted) return { ok: false, code: 'side_chat_parent_deleted' }
  if (input.parent.workspaceId !== input.workspaceId) return { ok: false, code: 'side_chat_cross_workspace_forbidden' }
  if (input.parent.threadRelation === 'subagent') return { ok: false, code: 'side_chat_subagent_parent_forbidden' }
  if (input.stopParentThread) return { ok: false, code: 'side_chat_cannot_stop_parent' }
  if (input.markAsBotHome) return { ok: false, code: 'side_chat_cannot_be_bot_home' }

  if (input.requestedEnvironmentId !== undefined && input.requestedEnvironmentId !== input.parent.environmentId) {
    return { ok: false, code: 'side_chat_environment_mismatch' }
  }

  return {
    ok: true,
    mode: 'side_chat',
    threadRelation: 'side',
    workspaceId: input.workspaceId,
    newThreadId: input.newThreadId,
    parentThreadId: input.parent.id,
    environmentId: input.parent.environmentId,
    taskId: input.parent.taskId,
    botId: input.parent.botId,
    preservesParentThread: true,
    displacesPrimaryThread: false,
    subjectToTaskDeduplication: false,
    visibleInBudgetLabels: true,
  }
}
