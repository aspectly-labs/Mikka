import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BOT_MENTION_CHIP_PREFIX,
  parseMentionChipAgentId,
  resolveMentionRouting,
  textMentionsHandle,
  type RoutableAgent,
} from './mention-routing-contract'

const COORDINATOR: RoutableAgent = {
  id: 'coord-1',
  name: 'Coordinator',
  kind: 'coordinator',
  workspaceId: 'ws-1',
  ownerId: 'user-1',
  environmentId: null,
  active: true,
  sharedInWorkspace: true,
}

const BOT_ENV_A: RoutableAgent = {
  id: 'bot-a',
  name: 'Backend',
  kind: 'bot',
  workspaceId: 'ws-1',
  ownerId: 'user-1',
  environmentId: 'env-a',
  active: true,
  sharedInWorkspace: true,
}

const BOT_ENV_A_2: RoutableAgent = {
  id: 'bot-a2',
  name: 'Reviewer',
  kind: 'bot',
  workspaceId: 'ws-1',
  ownerId: 'user-1',
  environmentId: 'env-a',
  active: true,
  sharedInWorkspace: true,
}

const BOT_ENV_B: RoutableAgent = {
  id: 'bot-b',
  name: 'Mobile',
  kind: 'bot',
  workspaceId: 'ws-1',
  ownerId: 'user-1',
  environmentId: 'env-b',
  active: true,
  sharedInWorkspace: true,
}

test('textMentionsHandle and parseMentionChipAgentId respect word boundaries and chip prefixes', () => {
  assert.equal(parseMentionChipAgentId(`${BOT_MENTION_CHIP_PREFIX}bot-a`), 'bot-a')
  assert.equal(parseMentionChipAgentId('bot-a'), 'bot-a')

  assert.equal(textMentionsHandle('Hey @Backend, please check this.', 'Backend'), true)
  assert.equal(textMentionsHandle('@backend', 'Backend'), true)
  assert.equal(textMentionsHandle('email@backend.com', 'Backend'), false)
  assert.equal(textMentionsHandle('@BackendOps check', 'Backend'), false)
})

test('same-Environment Bot mentions route directly and deduplicate chip + text mentions', () => {
  const result = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-1',
    threadEnvironmentId: 'env-a',
    messageText: 'Please review @Backend and @Reviewer — cc @Backend!',
    mentionChips: [{ id: 'bot:bot-a', label: 'Backend' }],
    candidates: [COORDINATOR, BOT_ENV_A, BOT_ENV_A_2, BOT_ENV_B],
  })

  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.requiresTask, false)
    assert.equal(result.rejected.length, 0)
    assert.deepEqual(
      result.targets.map(t => ({ id: t.agentId, mode: t.mode, via: t.via })),
      [
        { id: 'bot-a', mode: 'bot_direct', via: 'chip' },
        { id: 'bot-a2', mode: 'bot_direct', via: 'text' },
      ],
    )
  }
})

test('cross-Environment Bot mention is rejected fail-closed without silently crossing Environments', () => {
  const strict = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-1',
    threadEnvironmentId: 'env-a',
    messageText: 'Ask @Mobile to build iOS',
    candidates: [COORDINATOR, BOT_ENV_A, BOT_ENV_B],
  })

  assert.equal(strict.ok, true)
  if (strict.ok) {
    assert.equal(strict.targets.length, 0)
    assert.deepEqual(strict.rejected, [
      { targetRef: '@Mobile', agentId: 'bot-b', reason: 'cross_environment_forbidden' },
    ])
  }

  const withFallback = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-1',
    threadEnvironmentId: 'env-a',
    messageText: 'Ask @Mobile to build iOS',
    candidates: [COORDINATOR, BOT_ENV_A, BOT_ENV_B],
    fallbackToCoordinatorOnBlockedMention: true,
  })

  assert.equal(withFallback.ok, true)
  if (withFallback.ok) {
    assert.equal(withFallback.rejected[0]?.reason, 'cross_environment_forbidden')
    assert.deepEqual(withFallback.targets, [
      {
        agentId: 'coord-1',
        agentName: 'Coordinator',
        mode: 'coordinator_triage',
        environmentId: null,
        via: 'default_triage',
      },
    ])
  }
})

test('explicit @coordinator and standalone threads without mentions route to Coordinator triage', () => {
  const explicit = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-2',
    threadEnvironmentId: 'env-a',
    messageText: '@coordinator triage this across repos',
    candidates: [COORDINATOR, BOT_ENV_A],
  })
  assert.equal(explicit.ok, true)
  if (explicit.ok) {
    assert.deepEqual(explicit.targets, [
      {
        agentId: 'coord-1',
        agentName: 'Coordinator',
        mode: 'coordinator_triage',
        environmentId: null,
        via: 'text',
      },
    ])
  }

  const standalone = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-standalone',
    threadEnvironmentId: null,
    messageText: 'Summarize today status',
    candidates: [COORDINATOR, BOT_ENV_A],
  })
  assert.equal(standalone.ok, true)
  if (standalone.ok) {
    assert.equal(standalone.targets[0]?.mode, 'coordinator_triage')
    assert.equal(standalone.targets[0]?.via, 'default_triage')
  }
})

test('unmentioned thread with assigned same-Environment Bot routes to assignedBotId', () => {
  const result = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    threadId: 'thread-3',
    threadEnvironmentId: 'env-a',
    assignedBotId: 'bot-a',
    messageText: 'Continue the refactor',
    candidates: [COORDINATOR, BOT_ENV_A],
  })

  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.targets, [
      {
        agentId: 'bot-a',
        agentName: 'Backend',
        mode: 'bot_direct',
        environmentId: 'env-a',
        via: 'assigned_bot',
      },
    ])
  }
})

test('fails closed on invalid Coordinator binding, unbound Bot, inactive Bot, and private other-user Bot', () => {
  const badCoord = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-1',
    messageText: 'hi',
    candidates: [{ ...COORDINATOR, environmentId: 'env-a' }],
  })
  assert.equal(badCoord.ok, false)
  if (!badCoord.ok) assert.equal(badCoord.code, 'invalid_coordinator_binding')

  const invalidBots = resolveMentionRouting({
    workspaceId: 'ws-1',
    senderUserId: 'user-2',
    threadEnvironmentId: 'env-a',
    mentionChips: [
      { id: 'bot:bot-unbound' },
      { id: 'bot:bot-inactive' },
      { id: 'bot:bot-private' },
      { id: 'bot:missing' },
    ],
    candidates: [
      COORDINATOR,
      { ...BOT_ENV_A, id: 'bot-unbound', environmentId: null },
      { ...BOT_ENV_A, id: 'bot-inactive', active: false },
      { ...BOT_ENV_A, id: 'bot-private', ownerId: 'user-1', sharedInWorkspace: false },
    ],
  })

  assert.equal(invalidBots.ok, true)
  if (invalidBots.ok) {
    assert.equal(invalidBots.targets.length, 0)
    assert.deepEqual(
      invalidBots.rejected.map(r => r.reason),
      [
        'invalid_bot_binding',
        'bot_unavailable',
        'bot_not_accessible',
        'unknown_mention_target',
      ],
    )
  }

  const badInput = resolveMentionRouting({ workspaceId: '' })
  assert.equal(badInput.ok, false)
  if (!badInput.ok) assert.equal(badInput.code, 'invalid_input')
})
