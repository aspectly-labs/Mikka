import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  COLLABORATION_MODES,
  COLLABORATION_MODE_SEMANTICS,
  canModeDisplacePrimaryThread,
  getCollaborationModeSemantics,
  isCollaborationMode,
  mustPreserveExistingThread,
  validateCrewTurnRequest,
  validateSideChatSpawnRequest,
  type CrewParticipant,
  type SideChatParentThread,
} from './crew-and-sidechat-contract'

const WORKSPACE_ID = 'ws-1'

function makeCrewParticipants(overrides: Partial<CrewParticipant>[] = []): CrewParticipant[] {
  const defaults: CrewParticipant[] = [
    { id: 'member-1', kind: 'member', workspaceId: WORKSPACE_ID, environmentId: null, active: true },
    { id: 'bot-a', kind: 'bot', workspaceId: WORKSPACE_ID, environmentId: 'env-a', active: true },
    { id: 'coord-1', kind: 'coordinator', workspaceId: WORKSPACE_ID, environmentId: null, active: true },
  ]
  return defaults.map((participant, index) => ({ ...participant, ...(overrides[index] ?? {}) }))
}

function makeParentThread(overrides: Partial<SideChatParentThread> = {}): SideChatParentThread {
  return {
    id: 'thread-parent',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-a',
    taskId: 'task-1',
    botId: 'bot-a',
    threadRelation: null,
    deleted: false,
    ...overrides,
  }
}

test('5-mode collaboration semantics matrix separates Replace from non-destructive modes (#4073)', () => {
  assert.deepEqual([...COLLABORATION_MODES], ['crew', 'side_chat', 'fork', 'subagent', 'replace'])

  for (const mode of ['crew', 'side_chat', 'fork', 'subagent'] as const) {
    assert.equal(mustPreserveExistingThread(mode), true, `${mode} preserves parent thread`)
    assert.equal(canModeDisplacePrimaryThread(mode), false, `${mode} never displaces primary thread`)
    assert.equal(COLLABORATION_MODE_SEMANTICS[mode].stopsExistingThread, false)
    assert.equal(COLLABORATION_MODE_SEMANTICS[mode].subjectToTaskDeduplication, false)
    assert.equal(COLLABORATION_MODE_SEMANTICS[mode].allowsPersonalCredentialSharing, false)
  }

  assert.equal(mustPreserveExistingThread('replace'), false)
  assert.equal(canModeDisplacePrimaryThread('replace'), true)
  assert.equal(COLLABORATION_MODE_SEMANTICS.replace.stopsExistingThread, true)
  assert.equal(COLLABORATION_MODE_SEMANTICS.subagent.createsTopLevelThread, false)
  assert.equal(COLLABORATION_MODE_SEMANTICS.crew.createsTopLevelThread, true)
  assert.equal(COLLABORATION_MODE_SEMANTICS.side_chat.createsTopLevelThread, true)
  assert.equal(COLLABORATION_MODE_SEMANTICS.side_chat.threadRelation, 'side')
  assert.equal(COLLABORATION_MODE_SEMANTICS.crew.runKind, 'group_chat')

  assert.equal(isCollaborationMode('crew'), true)
  assert.equal(isCollaborationMode('side_chat'), true)
  assert.equal(isCollaborationMode('unknown_mode'), false)
  assert.equal(getCollaborationModeSemantics('unknown_mode'), null)
  assert.equal(getCollaborationModeSemantics('crew')?.runKind, 'group_chat')
})

test('validateCrewTurnRequest accepts valid public and private-peer Crew turns', () => {
  const publicTurn = validateCrewTurnRequest({
    workspaceId: WORKSPACE_ID,
    conversationId: 'conv-1',
    senderId: 'member-1',
    participants: makeCrewParticipants(),
    taskId: null,
  })
  assert.deepEqual(publicTurn, {
    ok: true,
    mode: 'crew',
    runKind: 'group_chat',
    workspaceId: WORKSPACE_ID,
    conversationId: 'conv-1',
    taskId: null,
    activeParticipantIds: ['member-1', 'bot-a', 'coord-1'],
    visibility: 'public',
    privateTo: null,
    preservesPrimaryThreads: true,
    displacesPrimaryThread: false,
    subjectToTaskDeduplication: false,
  })

  const privateTurn = validateCrewTurnRequest({
    workspaceId: WORKSPACE_ID,
    conversationId: 'conv-1',
    senderId: 'bot-a',
    participants: makeCrewParticipants(),
    taskId: 'task-42',
    privateTo: 'coord-1',
  })
  assert.equal(privateTurn.ok, true)
  if (privateTurn.ok) {
    assert.equal(privateTurn.visibility, 'private_peer')
    assert.equal(privateTurn.privateTo, 'coord-1')
    assert.equal(privateTurn.taskId, 'task-42')
  }
})

test('validateCrewTurnRequest rejects destructive, cross-tenant, credential-sharing, and invalid-binding requests', () => {
  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants(),
      stopPrimaryThreads: true,
    }),
    { ok: false, code: 'crew_cannot_stop_primary_threads' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants(),
      sharePersonalCredentials: true,
    }),
    { ok: false, code: 'crew_personal_credentials_not_shareable' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants([{}, { workspaceId: 'ws-other' }]),
    }),
    { ok: false, code: 'crew_cross_workspace_participant' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants([{}, { environmentId: null }]),
    }),
    { ok: false, code: 'crew_standard_bot_requires_environment' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants([{}, {}, { environmentId: 'env-illegal' }]),
    }),
    { ok: false, code: 'crew_coordinator_cannot_bind_environment' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants(),
      privateTo: 'member-1',
    }),
    { ok: false, code: 'crew_private_target_invalid' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: makeCrewParticipants(),
      privateTo: 'outsider-bot',
    }),
    { ok: false, code: 'crew_private_target_invalid' },
  )

  assert.deepEqual(
    validateCrewTurnRequest({
      workspaceId: WORKSPACE_ID,
      conversationId: 'conv-1',
      senderId: 'member-1',
      participants: [makeCrewParticipants()[0]!],
    }),
    { ok: false, code: 'crew_participants_insufficient' },
  )
})

test('validateSideChatSpawnRequest preserves parent thread, immutable Environment, and standalone or Task-linked lineage', () => {
  const linked = validateSideChatSpawnRequest({
    workspaceId: WORKSPACE_ID,
    newThreadId: 'thread-side-1',
    parent: makeParentThread(),
  })
  assert.deepEqual(linked, {
    ok: true,
    mode: 'side_chat',
    threadRelation: 'side',
    workspaceId: WORKSPACE_ID,
    newThreadId: 'thread-side-1',
    parentThreadId: 'thread-parent',
    environmentId: 'env-a',
    taskId: 'task-1',
    botId: 'bot-a',
    preservesParentThread: true,
    displacesPrimaryThread: false,
    subjectToTaskDeduplication: false,
    visibleInBudgetLabels: true,
  })

  const standalone = validateSideChatSpawnRequest({
    workspaceId: WORKSPACE_ID,
    newThreadId: 'thread-side-2',
    parent: makeParentThread({ environmentId: null, taskId: null, botId: null }),
    requestedEnvironmentId: null,
  })
  assert.equal(standalone.ok, true)
  if (standalone.ok) {
    assert.equal(standalone.environmentId, null)
    assert.equal(standalone.taskId, null)
    assert.equal(standalone.botId, null)
  }
})

test('validateSideChatSpawnRequest rejects environment mutation, stopping parent, bot_home promotion, and invalid lineage', () => {
  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread({ environmentId: 'env-a' }),
      requestedEnvironmentId: 'env-b',
    }),
    { ok: false, code: 'side_chat_environment_mismatch' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread(),
      stopParentThread: true,
    }),
    { ok: false, code: 'side_chat_cannot_stop_parent' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread(),
      markAsBotHome: true,
    }),
    { ok: false, code: 'side_chat_cannot_be_bot_home' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread({ threadRelation: 'subagent' }),
    }),
    { ok: false, code: 'side_chat_subagent_parent_forbidden' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread({ deleted: true }),
    }),
    { ok: false, code: 'side_chat_parent_deleted' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-parent',
      parent: makeParentThread(),
    }),
    { ok: false, code: 'side_chat_self_parent_forbidden' },
  )

  assert.deepEqual(
    validateSideChatSpawnRequest({
      workspaceId: WORKSPACE_ID,
      newThreadId: 'thread-side-1',
      parent: makeParentThread({ workspaceId: 'ws-other' }),
    }),
    { ok: false, code: 'side_chat_cross_workspace_forbidden' },
  )
})
