import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertThreadCreation,
  ThreadInvariantError,
  type BotBindingTarget,
} from './invariants'

const WS_A = '00000000-0000-4000-8000-000000000001'
const WS_B = '00000000-0000-4000-8000-000000000002'
const ENV_1 = '10000000-0000-4000-8000-000000000001'
const ENV_2 = '10000000-0000-4000-8000-000000000002'

const BOT_A_ENV1: BotBindingTarget = { workspaceId: WS_A, environmentId: ENV_1 }
const BOT_OTHER_WS: BotBindingTarget = { workspaceId: WS_B, environmentId: ENV_1 }
const COORDINATOR_A: BotBindingTarget = { workspaceId: WS_A, environmentId: ENV_2 }

function expectInvariant(fn: () => void, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof ThreadInvariantError && error.code === code, `expected ${code}`)
}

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

  expectInvariant(() => assertThreadCreation({
    workspaceId: WS_A,
    kind: 'work',
    environmentId: null,
    bot: { workspaceId: WS_A, environmentId: null },
  }), 'standard_bot_requires_environment')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'bot_home', environmentId: null, bot: null }), 'bot_home_requires_bot')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_2, bot: BOT_A_ENV1 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: null, bot: BOT_A_ENV1 }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: COORDINATOR_A }), 'thread_environment_mismatch')
  expectInvariant(() => assertThreadCreation({ workspaceId: WS_A, kind: 'work', environmentId: ENV_1, bot: BOT_OTHER_WS }), 'thread_workspace_mismatch')
})
