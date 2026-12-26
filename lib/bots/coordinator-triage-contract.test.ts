import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CoordinatorTriageError,
  evaluateCoordinatorTriage,
  type CoordinatorIdentity,
  type TriageBotCandidate,
  type TriageEnvironmentCandidate,
} from './coordinator-triage-contract'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const ENV_2 = '20000000-0000-4000-8000-000000000002'
const COORD_ID = '30000000-0000-4000-8000-000000000001'
const BOT_ENV1_A = '30000000-0000-4000-8000-000000000002'
const BOT_ENV1_B = '30000000-0000-4000-8000-000000000003'
const BOT_ENV2 = '30000000-0000-4000-8000-000000000004'
const BOT_FOREIGN = '30000000-0000-4000-8000-000000000005'
const BOT_ARCHIVED = '30000000-0000-4000-8000-000000000006'

const COORDINATOR: CoordinatorIdentity = {
  id: COORD_ID,
  workspaceId: WS_A,
  isCoordinator: true,
  environmentId: null,
}

const ENV1_LIVE: TriageEnvironmentCandidate = { id: ENV_1, workspaceId: WS_A, archivedAt: null }
const ENV2_LIVE: TriageEnvironmentCandidate = { id: ENV_2, workspaceId: WS_A, archivedAt: null }
const ENV_FOREIGN: TriageEnvironmentCandidate = { id: ENV_1, workspaceId: WS_B, archivedAt: null }
const ENV_ARCHIVED: TriageEnvironmentCandidate = { id: ENV_1, workspaceId: WS_A, archivedAt: '2026-12-01T00:00:00Z' }

const BOTS: TriageBotCandidate[] = [
  { id: BOT_ENV1_B, workspaceId: WS_A, name: 'Beta', isCoordinator: false, environmentId: ENV_1, archivedAt: null },
  { id: BOT_ENV1_A, workspaceId: WS_A, name: 'Alpha', isCoordinator: false, environmentId: ENV_1, archivedAt: null },
  { id: BOT_ENV2, workspaceId: WS_A, name: 'Gamma', isCoordinator: false, environmentId: ENV_2, archivedAt: null },
  { id: BOT_FOREIGN, workspaceId: WS_B, name: 'Foreign', isCoordinator: false, environmentId: ENV_1, archivedAt: null },
  { id: BOT_ARCHIVED, workspaceId: WS_A, name: 'Archived', isCoordinator: false, environmentId: ENV_1, archivedAt: '2026-12-01T00:00:00Z' },
]

function expectCode(fn: () => void, code: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof CoordinatorTriageError && err.code === code,
    `expected ${code}`,
  )
}

test('Coordinator answers general Q&A in bot_home without creating Threads or Tasks', () => {
  const decision = evaluateCoordinatorTriage({
    coordinator: COORDINATOR,
    targetEnvironment: null,
    availableBots: BOTS,
  })
  assert.deepEqual(decision, {
    action: 'answer_in_home_thread',
    workspaceId: WS_A,
    targetBotId: COORD_ID,
    targetEnvironmentId: null,
    createsThread: false,
    createsTask: false,
    threadKind: 'bot_home',
  })
})

test('Coordinator routes Environment work to matching same-workspace Bot or standalone Thread without implicit Task', () => {
  // Auto-selects deterministic live Bot in same workspace & Environment (Alpha before Beta)
  const auto = evaluateCoordinatorTriage({
    coordinator: COORDINATOR,
    targetEnvironment: ENV1_LIVE,
    availableBots: BOTS,
  })
  assert.deepEqual(auto, {
    action: 'dispatch_to_environment_bot',
    workspaceId: WS_A,
    targetBotId: BOT_ENV1_A,
    targetEnvironmentId: ENV_1,
    createsThread: true,
    createsTask: false,
    threadKind: 'work',
  })

  // Explicit Bot selection in same Environment
  const explicit = evaluateCoordinatorTriage({
    coordinator: COORDINATOR,
    targetEnvironment: ENV1_LIVE,
    requestedBotId: BOT_ENV1_B,
    availableBots: BOTS,
  })
  assert.equal(explicit.targetBotId, BOT_ENV1_B)
  assert.equal(explicit.createsTask, false)

  // No eligible Bot in target Environment -> standalone Environment-bound Thread (foreign Bot ignored!)
  const standalone = evaluateCoordinatorTriage({
    coordinator: COORDINATOR,
    targetEnvironment: ENV1_LIVE,
    availableBots: [BOTS[2]!, BOTS[3]!, BOTS[4]!], // only ENV_2, foreign WS_B, archived
  })
  assert.deepEqual(standalone, {
    action: 'create_standalone_environment_thread',
    workspaceId: WS_A,
    targetBotId: null,
    targetEnvironmentId: ENV_1,
    createsThread: true,
    createsTask: false,
    threadKind: 'work',
  })
})

test('Coordinator triage fails closed on non-Coordinator, implicit Task, cross-workspace leak, archived target, and Environment mismatch', () => {
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: { ...COORDINATOR, isCoordinator: false }, targetEnvironment: null, availableBots: BOTS }),
    'triage_requires_coordinator',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: { ...COORDINATOR, environmentId: ENV_1 }, targetEnvironment: null, availableBots: BOTS }),
    'coordinator_environment_must_be_null',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV1_LIVE, availableBots: BOTS, createImplicitTask: true }),
    'implicit_task_creation_forbidden',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV_FOREIGN, availableBots: BOTS }),
    'cross_workspace_environment_forbidden',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV_ARCHIVED, availableBots: BOTS }),
    'target_environment_archived',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV1_LIVE, requestedBotId: BOT_FOREIGN, availableBots: BOTS }),
    'cross_workspace_bot_forbidden',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV1_LIVE, requestedBotId: BOT_ARCHIVED, availableBots: BOTS }),
    'target_bot_archived',
  )
  expectCode(
    () => evaluateCoordinatorTriage({ coordinator: COORDINATOR, targetEnvironment: ENV2_LIVE, requestedBotId: BOT_ENV1_A, availableBots: BOTS }),
    'bot_environment_mismatch',
  )
})
