import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertBotCreationEnvironmentBinding,
  assertBotEnvironmentRebind,
  BotEnvironmentGuardError,
  type EnvironmentBindingCandidate,
} from './environment-binding-guard'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const BOT_1 = '20000000-0000-4000-8000-000000000001'
const ENV_1 = '30000000-0000-4000-8000-000000000001'
const ENV_2 = '30000000-0000-4000-8000-000000000002'

const LIVE_SHARED_ENV1: EnvironmentBindingCandidate = {
  id: ENV_1,
  workspaceId: WS_A,
  scope: 'workspace',
  archivedAt: null,
}

const LIVE_SHARED_ENV2: EnvironmentBindingCandidate = {
  id: ENV_2,
  workspaceId: WS_A,
  scope: 'workspace',
  archivedAt: null,
}

const PERSONAL_ENV1: EnvironmentBindingCandidate = {
  id: ENV_1,
  workspaceId: WS_A,
  scope: 'personal',
  archivedAt: null,
}

const ARCHIVED_ENV1: EnvironmentBindingCandidate = {
  id: ENV_1,
  workspaceId: WS_A,
  scope: 'workspace',
  archivedAt: '2026-12-01T00:00:00.000Z',
}

const FOREIGN_WS_ENV1: EnvironmentBindingCandidate = {
  id: ENV_1,
  workspaceId: WS_B,
  scope: 'workspace',
  archivedAt: null,
}

function expectCode(fn: () => void, code: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof BotEnvironmentGuardError && err.code === code,
    `expected ${code}`,
  )
}

test('Bot creation enforces 1:1 shared Environment for standard Bots and null for Coordinator', () => {
  const std = assertBotCreationEnvironmentBinding({
    workspaceId: WS_A,
    role: 'standard',
    environmentId: ENV_1,
    environment: LIVE_SHARED_ENV1,
  })
  assert.deepEqual(std, { allowed: true, role: 'standard', environmentId: ENV_1, initialBackfillBind: false })

  const coord = assertBotCreationEnvironmentBinding({
    workspaceId: WS_A,
    role: 'coordinator',
    environmentId: null,
    environment: null,
  })
  assert.deepEqual(coord, { allowed: true, role: 'coordinator', environmentId: null, initialBackfillBind: false })

  // Negative cases
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'standard', environmentId: null, environment: null }),
    'bot_environment_required',
  )
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'coordinator', environmentId: ENV_1, environment: LIVE_SHARED_ENV1 }),
    'coordinator_environment_must_be_null',
  )
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'standard', environmentId: ENV_1, environment: PERSONAL_ENV1 }),
    'bot_environment_unavailable',
  )
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'standard', environmentId: ENV_1, environment: ARCHIVED_ENV1 }),
    'bot_environment_unavailable',
  )
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'standard', environmentId: ENV_1, environment: FOREIGN_WS_ENV1 }),
    'bot_environment_workspace_mismatch',
  )
  expectCode(
    () => assertBotCreationEnvironmentBinding({ workspaceId: WS_A, role: 'standard', environmentId: ENV_1, environment: null }),
    'bot_environment_unavailable',
  )
})

test('Bot Environment rebind is forbidden while active/running, when threads exist, or once already bound', () => {
  // No-op keep same Environment is allowed
  const noop = assertBotEnvironmentRebind({
    botId: BOT_1,
    workspaceId: WS_A,
    role: 'standard',
    currentEnvironmentId: ENV_1,
    nextEnvironmentId: ENV_1,
    nextEnvironment: LIVE_SHARED_ENV1,
    activeRunCount: 2,
    boundThreadCount: 5,
  })
  assert.equal(noop.environmentId, ENV_1)
  assert.equal(noop.initialBackfillBind, false)

  // Forbidden: rebinding while active runs exist
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'standard',
        currentEnvironmentId: ENV_1,
        nextEnvironmentId: ENV_2,
        nextEnvironment: LIVE_SHARED_ENV2,
        activeRunCount: 1,
        boundThreadCount: 0,
      }),
    'bot_environment_rebind_forbidden_while_active',
  )

  // Forbidden: rebinding when bound threads exist
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'standard',
        currentEnvironmentId: ENV_1,
        nextEnvironmentId: ENV_2,
        nextEnvironment: LIVE_SHARED_ENV2,
        activeRunCount: 0,
        boundThreadCount: 3,
      }),
    'bot_environment_rebind_forbidden_while_active',
  )

  // Forbidden: rebinding an already-bound standard Bot even when idle
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'standard',
        currentEnvironmentId: ENV_1,
        nextEnvironmentId: ENV_2,
        nextEnvironment: LIVE_SHARED_ENV2,
        activeRunCount: 0,
        boundThreadCount: 0,
      }),
    'bot_environment_immutable',
  )

  // Forbidden: clearing a bound standard Bot's Environment to null
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'standard',
        currentEnvironmentId: ENV_1,
        nextEnvironmentId: null,
        nextEnvironment: null,
        activeRunCount: 0,
        boundThreadCount: 0,
      }),
    'bot_environment_immutable',
  )

  // Forbidden: assigning any Environment to Coordinator
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'coordinator',
        currentEnvironmentId: null,
        nextEnvironmentId: ENV_1,
        nextEnvironment: LIVE_SHARED_ENV1,
        activeRunCount: 0,
        boundThreadCount: 0,
      }),
    'coordinator_environment_must_be_null',
  )

  // Allowed: one-time initial bind for a legacy idle standard Bot with null Environment
  const initial = assertBotEnvironmentRebind({
    botId: BOT_1,
    workspaceId: WS_A,
    role: 'standard',
    currentEnvironmentId: null,
    nextEnvironmentId: ENV_1,
    nextEnvironment: LIVE_SHARED_ENV1,
    activeRunCount: 0,
    boundThreadCount: 0,
  })
  assert.deepEqual(initial, { allowed: true, role: 'standard', environmentId: ENV_1, initialBackfillBind: true })

  // Forbidden: legacy standard Bot with active runs cannot even backfill-bind mid-run
  expectCode(
    () =>
      assertBotEnvironmentRebind({
        botId: BOT_1,
        workspaceId: WS_A,
        role: 'standard',
        currentEnvironmentId: null,
        nextEnvironmentId: ENV_1,
        nextEnvironment: LIVE_SHARED_ENV1,
        activeRunCount: 1,
        boundThreadCount: 0,
      }),
    'bot_environment_rebind_forbidden_while_active',
  )
})
