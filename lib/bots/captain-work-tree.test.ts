import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCaptainWorkTree,
  type CaptainBotNodeInput,
  type CaptainThreadInput,
} from './captain-work-tree'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const ENV_2 = '20000000-0000-4000-8000-000000000002'
const COORD = '30000000-0000-4000-8000-000000000001'
const BOT_ALPHA = '30000000-0000-4000-8000-000000000002'
const BOT_ZETA = '30000000-0000-4000-8000-000000000003'
const BOT_ARCHIVED = '30000000-0000-4000-8000-000000000004'

const BOTS: CaptainBotNodeInput[] = [
  { id: BOT_ZETA, workspaceId: WS_A, name: 'Zeta', isCoordinator: false, environmentId: ENV_2, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
  { id: BOT_ALPHA, workspaceId: WS_A, name: 'Alpha', isCoordinator: false, environmentId: ENV_1, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
  { id: COORD, workspaceId: WS_A, name: 'Coordinator', isCoordinator: true, environmentId: null, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
  { id: BOT_ARCHIVED, workspaceId: WS_A, name: 'Old Bot', isCoordinator: false, environmentId: ENV_1, archivedAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z' },
  // Cross-workspace bot must be ignored
  { id: '30000000-0000-4000-8000-000000000099', workspaceId: WS_B, name: 'Foreign', isCoordinator: false, environmentId: ENV_1, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
]

test('Captain work tree orders Coordinator first, separates bot_home vs work, and enforces no Promote/Demote', () => {
  const threads: CaptainThreadInput[] = [
    { id: 't-coord-home', workspaceId: WS_A, kind: 'bot_home', botId: COORD, environmentId: null, title: 'Coordinator Chat', status: 'done', pinned: false, archivedAt: null, updatedAt: '2026-12-06T10:00:00Z' },
    { id: 't-alpha-home', workspaceId: WS_A, kind: 'bot_home', botId: BOT_ALPHA, environmentId: ENV_1, title: 'Alpha Chat', status: 'done', pinned: false, archivedAt: null, updatedAt: '2026-12-06T10:00:00Z' },
    { id: 't-alpha-done', workspaceId: WS_A, kind: 'work', botId: BOT_ALPHA, environmentId: ENV_1, title: 'Done work', status: 'done', pinned: false, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
    { id: 't-alpha-working', workspaceId: WS_A, kind: 'work', botId: BOT_ALPHA, environmentId: ENV_1, title: 'Working', status: 'working', pinned: false, archivedAt: null, updatedAt: '2026-12-06T11:00:00Z' },
    { id: 't-alpha-needs', workspaceId: WS_A, kind: 'work', botId: BOT_ALPHA, environmentId: ENV_1, title: 'Needs input', status: 'needs_you', pinned: false, archivedAt: null, updatedAt: '2026-12-06T09:00:00Z' },
    { id: 't-alpha-pinned', workspaceId: WS_A, kind: 'work', botId: BOT_ALPHA, environmentId: ENV_1, title: 'Pinned done', status: 'done', pinned: true, archivedAt: null, updatedAt: '2026-12-06T08:00:00Z' },
    { id: 't-standalone', workspaceId: WS_A, kind: 'work', botId: null, environmentId: ENV_1, title: 'Standalone Env1', status: 'waiting', pinned: false, archivedAt: null, updatedAt: '2026-12-06T11:30:00Z' },
  ]

  const tree = buildCaptainWorkTree({ workspaceId: WS_A, bots: BOTS, threads })
  assert.deepEqual(tree.bots.map(b => b.botId), [COORD, BOT_ALPHA, BOT_ZETA])
  for (const bot of tree.bots) {
    assert.equal(bot.canPromote, false)
    assert.equal(bot.canDemote, false)
  }

  const coordGroup = tree.bots[0]!
  assert.equal(coordGroup.homeThread?.id, 't-coord-home')
  assert.equal(coordGroup.homeThread?.reparentable, false)
  assert.equal(coordGroup.workThreads.length, 0)

  const alphaGroup = tree.bots[1]!
  assert.equal(alphaGroup.homeThread?.id, 't-alpha-home')
  assert.equal(alphaGroup.homeThread?.reparentable, false)
  // Pinned first, then needs_you -> working -> done
  assert.deepEqual(
    alphaGroup.workThreads.map(t => t.id),
    ['t-alpha-pinned', 't-alpha-needs', 't-alpha-working', 't-alpha-done'],
  )
  assert.equal(alphaGroup.workThreads.every(t => t.reparentable), true)
  assert.equal(alphaGroup.activeWorkCount, 1)
  assert.equal(alphaGroup.needsAttentionCount, 1)

  assert.deepEqual(tree.standaloneThreads.map(t => t.id), ['t-standalone'])
  assert.equal(tree.standaloneThreads[0]?.reparentable, true)
})

test('Captain work tree fails closed on cross-Environment, cross-workspace, and invalid Bot-Environment bindings', () => {
  const invalidBots: CaptainBotNodeInput[] = [
    ...BOTS,
    // Standard bot missing Environment must be excluded
    { id: '30000000-0000-4000-8000-000000000010', workspaceId: WS_A, name: 'Unbound', isCoordinator: false, environmentId: null, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
    // Coordinator with non-null Environment must be excluded
    { id: '30000000-0000-4000-8000-000000000011', workspaceId: WS_A, name: 'Bad Coord', isCoordinator: true, environmentId: ENV_1, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
  ]

  const threads: CaptainThreadInput[] = [
    // Cross-Environment thread assigned to BOT_ALPHA (ENV_1) -> must be excluded
    { id: 't-wrong-env', workspaceId: WS_A, kind: 'work', botId: BOT_ALPHA, environmentId: ENV_2, title: 'Wrong Env', status: 'working', pinned: false, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
    // Environment-bound thread assigned to Coordinator (null) -> must be excluded
    { id: 't-coord-env', workspaceId: WS_A, kind: 'work', botId: COORD, environmentId: ENV_1, title: 'Coord Env', status: 'working', pinned: false, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
    // Cross-workspace thread -> must be excluded
    { id: 't-foreign-ws', workspaceId: WS_B, kind: 'work', botId: null, environmentId: ENV_1, title: 'Foreign', status: 'working', pinned: false, archivedAt: null, updatedAt: '2026-12-06T12:00:00Z' },
    // Orphaned work thread on archived Bot -> preserved as standalone when includeArchivedBots is false
    { id: 't-archived-bot-work', workspaceId: WS_A, kind: 'work', botId: BOT_ARCHIVED, environmentId: ENV_1, title: 'Survived', status: 'done', pinned: false, archivedAt: null, updatedAt: '2026-12-06T11:00:00Z' },
    // bot_home on archived Bot -> never promoted to standalone
    { id: 't-archived-bot-home', workspaceId: WS_A, kind: 'bot_home', botId: BOT_ARCHIVED, environmentId: ENV_1, title: 'Archived Home', status: 'done', pinned: false, archivedAt: null, updatedAt: '2026-12-06T11:00:00Z' },
  ]

  const tree = buildCaptainWorkTree({ workspaceId: WS_A, bots: invalidBots, threads })
  assert.deepEqual(tree.bots.map(b => b.botId), [COORD, BOT_ALPHA, BOT_ZETA])
  assert.equal(tree.bots[0]!.workThreads.length, 0)
  assert.equal(tree.bots[1]!.workThreads.length, 0)
  assert.deepEqual(tree.standaloneThreads.map(t => [t.id, t.botId]), [['t-archived-bot-work', null]])
})
