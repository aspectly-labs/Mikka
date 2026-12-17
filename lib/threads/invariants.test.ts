import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertBotEnvironmentBinding,
  assertThreadCreation,
  assertThreadEnvironmentUpdate,
  assertThreadReparenting,
  ThreadInvariantError,
  type BotBindingTarget,
  type ThreadInvariantSubject,
} from './invariants'

const WS_A = '00000000-0000-4000-8000-000000000001'
const WS_B = '00000000-0000-4000-8000-000000000002'
const ENV_1 = '10000000-0000-4000-8000-000000000001'
const ENV_2 = '10000000-0000-4000-8000-000000000002'

const BOT_A_ENV1: BotBindingTarget = { id: '20000000-0000-4000-8000-000000000001', workspaceId: WS_A, environmentId: ENV_1 }
const BOT_B_ENV1: BotBindingTarget = { id: '20000000-0000-4000-8000-000000000002', workspaceId: WS_A, environmentId: ENV_1 }
const BOT_C_ENV2: BotBindingTarget = { id: '20000000-0000-4000-8000-000000000003', workspaceId: WS_A, environmentId: ENV_2 }
const BOT_OTHER_WS: BotBindingTarget = { id: '20000000-0000-4000-8000-000000000004', workspaceId: WS_B, environmentId: ENV_1 }
const COORDINATOR_A: BotBindingTarget = { id: '20000000-0000-4000-8000-000000000005', workspaceId: WS_A, environmentId: ENV_2 }

function expectInvariant(fn: () => void, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof ThreadInvariantError && error.code === code, `expected ${code}`)
}

test('every Bot has an Environment', () => {
  assert.doesNotThrow(() => assertBotEnvironmentBinding({ environmentId: ENV_1 }))
  expectInvariant(() => assertBotEnvironmentBinding({ environmentId: null }), 'standard_bot_requires_environment')
})

test('Thread creation enforces bot_home binding, standalone options, and rigid Environment alignment', () => {
  // Standalone work threads: with Environment or null (non-repo work)
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: null }))
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: null, bot: null }))
  // Standard Bot work & bot_home threads with matching Environment
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: BOT_A_ENV1 }))
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'bot_home', environmentId: ENV_1, bot: BOT_A_ENV1 }))
  // Coordinator bot_home & work threads with its assigned Environment
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'bot_home', environmentId: ENV_2, bot: COORDINATOR_A }))
  assert.doesNotThrow(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_2, bot: COORDINATOR_A }))

  // Negative cases
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'bot_home', environmentId: null, bot: null }), 'bot_home_requires_bot')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_2, bot: BOT_A_ENV1 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: null, bot: BOT_A_ENV1 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: COORDINATOR_A }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: BOT_OTHER_WS }), 'thread_workspace_mismatch')
})

test('Thread.environment_id is strictly immutable once created', () => {
  assert.doesNotThrow(() => assertThreadEnvironmentUpdate(ENV_1, ENV_1))
  assert.doesNotThrow(() => assertThreadEnvironmentUpdate(null, null))
  expectInvariant(() => assertThreadEnvironmentUpdate(ENV_1, ENV_2), 'thread_environment_immutable')
  expectInvariant(() => assertThreadEnvironmentUpdate(ENV_1, null), 'thread_environment_immutable')
  expectInvariant(() => assertThreadEnvironmentUpdate(null, ENV_1), 'thread_environment_immutable')
})

test('Reparenting matrix: same-Environment & standalone allowed; cross-Environment, cross-workspace & bot_home forbidden', () => {
  const workInEnv1: ThreadInvariantSubject = { workspaceId: WS_A, kind: 'work', botId: BOT_A_ENV1.id, environmentId: ENV_1 }
  const standaloneEnv1: ThreadInvariantSubject = { workspaceId: WS_A, kind: 'work', botId: null, environmentId: ENV_1 }
  const standaloneNull: ThreadInvariantSubject = { workspaceId: WS_A, kind: 'work', botId: null, environmentId: null }
  const botHomeEnv1: ThreadInvariantSubject = { workspaceId: WS_A, kind: 'bot_home', botId: BOT_A_ENV1.id, environmentId: ENV_1 }
  const coordinatorHome: ThreadInvariantSubject = { workspaceId: WS_A, kind: 'bot_home', botId: COORDINATOR_A.id, environmentId: ENV_2 }

  // Allowed
  assert.doesNotThrow(() => assertThreadReparenting({ thread: workInEnv1, targetBot: BOT_B_ENV1 }))
  assert.doesNotThrow(() => assertThreadReparenting({ thread: workInEnv1, targetBot: null }))
  assert.doesNotThrow(() => assertThreadReparenting({ thread: standaloneEnv1, targetBot: BOT_B_ENV1 }))
  expectInvariant(() => assertThreadReparenting({ thread: standaloneNull, targetBot: COORDINATOR_A }), 'thread_environment_mismatch')

  // Forbidden
  expectInvariant(() => assertThreadReparenting({ thread: workInEnv1, targetBot: BOT_C_ENV2 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadReparenting({ thread: workInEnv1, targetBot: COORDINATOR_A }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadReparenting({ thread: workInEnv1, targetBot: BOT_OTHER_WS }), 'thread_workspace_mismatch')
  expectInvariant(() => assertThreadReparenting({ thread: standaloneEnv1, targetBot: BOT_C_ENV2 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadReparenting({ thread: standaloneNull, targetBot: BOT_A_ENV1 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadReparenting({ thread: botHomeEnv1, targetBot: BOT_B_ENV1 }), 'bot_home_not_reparentable')
  expectInvariant(() => assertThreadReparenting({ thread: botHomeEnv1, targetBot: null }), 'bot_home_not_reparentable')
  expectInvariant(() => assertThreadReparenting({ thread: coordinatorHome, targetBot: null }), 'bot_home_not_reparentable')
})
