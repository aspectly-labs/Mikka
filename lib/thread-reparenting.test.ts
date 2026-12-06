import assert from 'node:assert/strict'
import test from 'node:test'
import {
  evaluateThreadReparent,
  THREAD_REPARENT_CREDENTIAL_POLICY,
  type ReparentableThreadDescriptor,
  type ReparentTargetBotDescriptor,
} from './thread-reparenting-contract'

const WORKSPACE_A = '11111111-1111-4111-8111-111111111111'
const WORKSPACE_B = '22222222-2222-4222-8222-222222222222'
const ENV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BOT_A = 'aaaaaaaa-0001-4000-8000-000000000001'
const BOT_B = 'aaaaaaaa-0002-4000-8000-000000000002'
const BOT_ENV_B = 'bbbbbbbb-0003-4000-8000-000000000003'
const COORDINATOR = 'cccccccc-0004-4000-8000-000000000004'

const baseThread: ReparentableThreadDescriptor = {
  id: 'dddddddd-0001-4000-8000-000000000001',
  ownerId: 'user-owner',
  workspaceId: WORKSPACE_A,
  kind: 'implement',
  threadRelation: null,
  currentBotId: BOT_A,
  environmentId: ENV_A,
}

const botB: ReparentTargetBotDescriptor = {
  id: BOT_B,
  workspaceId: WORKSPACE_A,
  ownerId: 'user-owner',
  environmentId: ENV_A,
  archivedAt: null,
}

const botEnvB: ReparentTargetBotDescriptor = {
  id: BOT_ENV_B,
  workspaceId: WORKSPACE_A,
  ownerId: 'user-owner',
  environmentId: ENV_B,
  archivedAt: null,
}

const coordinatorBot: ReparentTargetBotDescriptor = {
  id: COORDINATOR,
  workspaceId: WORKSPACE_A,
  ownerId: 'user-owner',
  environmentId: null,
  isCoordinator: true,
  archivedAt: null,
}

test('allows reparenting a work thread between two Bots in the same Environment', () => {
  const decision = evaluateThreadReparent({
    actorUserId: 'user-owner',
    actorWorkspaceId: WORKSPACE_A,
    thread: baseThread,
    targetBot: botB,
  })
  assert.deepEqual(decision, {
    allowed: true,
    changed: true,
    previousBotId: BOT_A,
    nextBotId: BOT_B,
    environmentId: ENV_A,
    credentialPolicy: THREAD_REPARENT_CREDENTIAL_POLICY,
  })
  assert.equal(decision.credentialPolicy.transfersPersonalMcp, false)
  assert.equal(decision.credentialPolicy.transfersPersonalApiKeys, false)
  assert.equal(decision.credentialPolicy.preservesThreadEnvironment, true)
})

test('reparenting to the same Bot is a clean no-op', () => {
  const decision = evaluateThreadReparent({
    actorUserId: 'user-owner',
    actorWorkspaceId: WORKSPACE_A,
    thread: baseThread,
    targetBot: { ...botB, id: BOT_A },
  })
  assert.equal(decision.allowed, true)
  if (decision.allowed) {
    assert.equal(decision.changed, false)
    assert.equal(decision.nextBotId, BOT_A)
  }
})

test('allows detaching a work thread to standalone and re-attaching within the same Environment', () => {
  const detached = evaluateThreadReparent({
    actorUserId: 'user-owner',
    actorWorkspaceId: WORKSPACE_A,
    thread: baseThread,
    targetBot: null,
  })
  assert.equal(detached.allowed, true)
  if (detached.allowed) {
    assert.equal(detached.changed, true)
    assert.equal(detached.nextBotId, null)
    assert.equal(detached.environmentId, ENV_A)
  }

  const reattached = evaluateThreadReparent({
    actorUserId: 'user-owner',
    actorWorkspaceId: WORKSPACE_A,
    thread: { ...baseThread, currentBotId: null },
    targetBot: botB,
  })
  assert.equal(reattached.allowed, true)
  if (reattached.allowed) {
    assert.equal(reattached.changed, true)
    assert.equal(reattached.previousBotId, null)
    assert.equal(reattached.nextBotId, BOT_B)
    assert.equal(reattached.environmentId, ENV_A)
  }
})

test('allows attaching a non-Environment standalone work thread to Coordinator', () => {
  const decision = evaluateThreadReparent({
    actorUserId: 'user-owner',
    actorWorkspaceId: WORKSPACE_A,
    thread: { ...baseThread, currentBotId: null, environmentId: null },
    targetBot: coordinatorBot,
  })
  assert.equal(decision.allowed, true)
  if (decision.allowed) {
    assert.equal(decision.changed, true)
    assert.equal(decision.nextBotId, COORDINATOR)
    assert.equal(decision.environmentId, null)
  }
})

test('rejects cross-Environment reparenting and Environment-bound thread attachment to Coordinator', () => {
  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: botEnvB,
    }),
    { allowed: false, code: 'environmentMismatch' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: { ...baseThread, currentBotId: null, environmentId: null },
      targetBot: botB,
    }),
    { allowed: false, code: 'environmentMismatch' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: coordinatorBot,
    }),
    { allowed: false, code: 'coordinatorEnvironmentMismatch' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: { ...coordinatorBot, isCoordinator: undefined, environmentId: null },
    }),
    { allowed: false, code: 'coordinatorEnvironmentMismatch' },
  )
})

test('rejects bot_home, group_chat, and subagent threads from reparenting', () => {
  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: { ...baseThread, kind: 'bot_home' },
      targetBot: botB,
    }),
    { allowed: false, code: 'botHomeThreadNotReparentable' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: { ...baseThread, kind: 'bot_home' },
      targetBot: null,
    }),
    { allowed: false, code: 'botHomeThreadNotReparentable' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: { ...baseThread, kind: 'group_chat' },
      targetBot: botB,
    }),
    { allowed: false, code: 'threadKindNotReparentable' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: { ...baseThread, threadRelation: 'subagent' },
      targetBot: botB,
    }),
    { allowed: false, code: 'threadKindNotReparentable' },
  )
})

test('rejects non-owners, cross-workspace actors/targets, and archived or unowned Bots', () => {
  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'other-user',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: botB,
    }),
    { allowed: false, code: 'threadOwnerRequired' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_B,
      thread: baseThread,
      targetBot: { ...botB, workspaceId: WORKSPACE_B },
    }),
    { allowed: false, code: 'workspaceMismatch' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: { ...botB, workspaceId: WORKSPACE_B },
    }),
    { allowed: false, code: 'workspaceMismatch' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: { ...botB, archivedAt: new Date('2026-12-01T00:00:00Z') },
    }),
    { allowed: false, code: 'targetBotUnavailable' },
  )

  assert.deepEqual(
    evaluateThreadReparent({
      actorUserId: 'user-owner',
      actorWorkspaceId: WORKSPACE_A,
      thread: baseThread,
      targetBot: { ...botB, ownerId: null },
    }),
    { allowed: false, code: 'targetBotUnavailable' },
  )
})
