import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertBotDeletePreservesWork,
  BotLifecycleError,
  evaluateBotArchivePlan,
  evaluateBotDeletionPlan,
  type BotLifecycleSubject,
  type BotOwnedThreadRef,
} from './bot-lifecycle-contract'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const BOT_STD = '30000000-0000-4000-8000-000000000001'
const BOT_COORD = '30000000-0000-4000-8000-000000000002'

const STANDARD_BOT: BotLifecycleSubject = {
  id: BOT_STD,
  workspaceId: WS_A,
  isCoordinator: false,
  environmentId: ENV_1,
  environmentArchived: false,
  archivedAt: null,
}

const COORDINATOR_BOT: BotLifecycleSubject = {
  id: BOT_COORD,
  workspaceId: WS_A,
  isCoordinator: true,
  environmentId: null,
  environmentArchived: false,
  archivedAt: null,
}

function expectCode(fn: () => void, code: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof BotLifecycleError && err.code === code,
    `expected ${code}`,
  )
}

test('deleting a standard Bot cascades only bot_home and preserves all work Threads, Environments, Tasks, and Artifacts', () => {
  const threads: BotOwnedThreadRef[] = [
    { id: 't-home', workspaceId: WS_A, kind: 'bot_home', botId: BOT_STD, environmentId: ENV_1, issueId: null, artifactIds: ['art-home'] },
    { id: 't-work-2', workspaceId: WS_A, kind: 'work', botId: BOT_STD, environmentId: ENV_1, issueId: 'issue-2', artifactIds: ['art-2'] },
    { id: 't-work-1', workspaceId: WS_A, kind: 'work', botId: BOT_STD, environmentId: ENV_1, issueId: null, artifactIds: ['art-1'] },
    // Thread belonging to another Bot is untouched
    { id: 't-other', workspaceId: WS_A, kind: 'work', botId: BOT_COORD, environmentId: null, issueId: 'issue-other', artifactIds: ['art-other'] },
  ]

  const plan = evaluateBotDeletionPlan(STANDARD_BOT, threads)
  assert.deepEqual(plan.cascadeDeleteHomeThreadIds, ['t-home'])
  assert.deepEqual(plan.detachedWorkThreads, [
    { threadId: 't-work-1', nextBotId: null, preservedEnvironmentId: ENV_1, preservedIssueId: null },
    { threadId: 't-work-2', nextBotId: null, preservedEnvironmentId: ENV_1, preservedIssueId: 'issue-2' },
  ])
  assert.deepEqual(plan.preservedTaskIds, ['issue-2'])
  assert.deepEqual(plan.preservedArtifactIds, ['art-1', 'art-2', 'art-home'])
  assert.equal(plan.deletedWorkThreadCount, 0)
  assert.equal(plan.deletedTaskCount, 0)
  assert.equal(plan.deletedArtifactCount, 0)
})

test('Coordinator cannot be archived or deleted, and archive/restore preserves all resources', () => {
  expectCode(() => evaluateBotArchivePlan(COORDINATOR_BOT, 'archive'), 'coordinator_cannot_be_archived')
  expectCode(() => evaluateBotDeletionPlan(COORDINATOR_BOT, []), 'coordinator_cannot_be_deleted')

  const archived = evaluateBotArchivePlan(STANDARD_BOT, 'archive')
  assert.deepEqual(archived, {
    botId: BOT_STD,
    workspaceId: WS_A,
    action: 'archive',
    nextArchived: true,
    preservedEnvironmentId: ENV_1,
    cascadeDeletedThreads: 0,
    cascadeDeletedTasks: 0,
    cascadeDeletedArtifacts: 0,
  })

  expectCode(
    () => evaluateBotArchivePlan({ ...STANDARD_BOT, archivedAt: '2026-12-06T00:00:00Z' }, 'archive'),
    'bot_already_archived',
  )
  expectCode(() => evaluateBotArchivePlan(STANDARD_BOT, 'restore'), 'bot_not_archived')
  expectCode(
    () => evaluateBotArchivePlan({ ...STANDARD_BOT, archivedAt: '2026-12-06T00:00:00Z', environmentArchived: true }, 'restore'),
    'bot_environment_archived',
  )

  const restored = evaluateBotArchivePlan({ ...STANDARD_BOT, archivedAt: '2026-12-06T00:00:00Z' }, 'restore')
  assert.equal(restored.nextArchived, false)
  assert.equal(restored.preservedEnvironmentId, ENV_1)
})

test('Bot deletion fails closed on cross-workspace thread and rejects cascading work threads, Tasks, or Artifacts', () => {
  expectCode(
    () =>
      evaluateBotDeletionPlan(STANDARD_BOT, [
        { id: 't-foreign', workspaceId: WS_B, kind: 'work', botId: BOT_STD, environmentId: ENV_1, issueId: null, artifactIds: [] },
      ]),
    'cross_workspace_thread_forbidden',
  )

  assert.doesNotThrow(() => assertBotDeletePreservesWork({ deletedWorkThreadIds: [], deletedTaskIds: [], deletedArtifactIds: [] }))
  expectCode(
    () => assertBotDeletePreservesWork({ deletedWorkThreadIds: ['t-1'], deletedTaskIds: [], deletedArtifactIds: [] }),
    'bot_delete_cannot_cascade_work_thread',
  )
  expectCode(
    () => assertBotDeletePreservesWork({ deletedWorkThreadIds: [], deletedTaskIds: ['issue-1'], deletedArtifactIds: [] }),
    'bot_delete_cannot_cascade_task',
  )
  expectCode(
    () => assertBotDeletePreservesWork({ deletedWorkThreadIds: [], deletedTaskIds: [], deletedArtifactIds: ['art-1'] }),
    'bot_delete_cannot_cascade_artifact',
  )
})
