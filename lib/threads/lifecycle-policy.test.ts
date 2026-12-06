import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  applyTaskMutationToThread,
  assertTaskMutationPreservesThreads,
  evaluateTaskMutationThreadEffect,
  TASK_LIFECYCLE_MUTATIONS,
  ThreadLifecyclePolicyError,
  type ThreadLifecycleSnapshot,
} from './lifecycle-policy'

const WS_A = '10000000-0000-4000-8000-000000000001'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const ENV_2 = '20000000-0000-4000-8000-000000000002'
const BOT_1 = '30000000-0000-4000-8000-000000000001'
const ISSUE_1 = '40000000-0000-4000-8000-000000000001'
const THREAD_1 = '50000000-0000-4000-8000-000000000001'
const RUN_1 = '60000000-0000-4000-8000-000000000001'
const RUN_2 = '60000000-0000-4000-8000-000000000002'

const LINKED_WORK_THREAD: ThreadLifecycleSnapshot = {
  id: THREAD_1,
  workspaceId: WS_A,
  kind: 'work',
  botId: BOT_1,
  environmentId: ENV_1,
  issueId: ISSUE_1,
  archivedAt: null,
  messageCount: 14,
  runIds: [RUN_1, RUN_2],
}

test('deleting or unlinking a Task detaches issueId while preserving Thread identity, history, Bot, and Environment', () => {
  for (const mutation of ['delete_task', 'unlink_task'] as const) {
    const effect = evaluateTaskMutationThreadEffect(mutation, LINKED_WORK_THREAD)
    assert.equal(effect.deleteThread, false)
    assert.equal(effect.clearHistory, false)
    assert.equal(effect.archiveThread, false)
    assert.equal(effect.preserveIndependentExecution, true)
    assert.equal(effect.nextIssueId, null)
    assert.equal(effect.nextEnvironmentId, ENV_1)
    assert.equal(effect.nextBotId, BOT_1)

    const next = applyTaskMutationToThread(mutation, LINKED_WORK_THREAD)
    assert.equal(next.id, THREAD_1)
    assert.equal(next.issueId, null)
    assert.equal(next.environmentId, ENV_1)
    assert.equal(next.botId, BOT_1)
    assert.equal(next.archivedAt, null)
    assert.equal(next.messageCount, 14)
    assert.deepEqual(next.runIds, [RUN_1, RUN_2])
  }
})

test('archiving or restoring a Task leaves linked Threads active, linked, and history intact', () => {
  for (const mutation of ['archive_task', 'restore_task'] as const) {
    const effect = evaluateTaskMutationThreadEffect(mutation, LINKED_WORK_THREAD)
    assert.equal(effect.deleteThread, false)
    assert.equal(effect.clearHistory, false)
    assert.equal(effect.archiveThread, false)
    assert.equal(effect.nextIssueId, ISSUE_1)

    const next = applyTaskMutationToThread(mutation, LINKED_WORK_THREAD)
    assert.deepEqual(next, LINKED_WORK_THREAD)
  }
})

test('guard rejects any Task mutation plan that deletes a Thread, clears history, mutates Environment, or binds bot_home', () => {
  for (const mutation of TASK_LIFECYCLE_MUTATIONS) {
    assert.throws(
      () =>
        assertTaskMutationPreservesThreads({
          mutation,
          thread: LINKED_WORK_THREAD,
          deleteThread: true,
          clearHistory: false,
          nextEnvironmentId: ENV_1,
        }),
      (err: unknown) => err instanceof ThreadLifecyclePolicyError && err.code === 'task_mutation_cannot_delete_thread',
    )
    assert.throws(
      () =>
        assertTaskMutationPreservesThreads({
          mutation,
          thread: LINKED_WORK_THREAD,
          deleteThread: false,
          clearHistory: true,
          nextEnvironmentId: ENV_1,
        }),
      (err: unknown) => err instanceof ThreadLifecyclePolicyError && err.code === 'task_mutation_cannot_clear_thread_history',
    )
    assert.throws(
      () =>
        assertTaskMutationPreservesThreads({
          mutation,
          thread: LINKED_WORK_THREAD,
          deleteThread: false,
          clearHistory: false,
          nextEnvironmentId: ENV_2,
        }),
      (err: unknown) => err instanceof ThreadLifecyclePolicyError && err.code === 'task_mutation_cannot_mutate_thread_environment',
    )
  }

  assert.throws(
    () =>
      assertTaskMutationPreservesThreads({
        mutation: 'restore_task',
        thread: { id: THREAD_1, kind: 'bot_home', environmentId: ENV_1 },
        deleteThread: false,
        clearHistory: false,
        nextEnvironmentId: ENV_1,
        nextIssueId: ISSUE_1,
      }),
    (err: unknown) => err instanceof ThreadLifecyclePolicyError && err.code === 'bot_home_cannot_bind_task',
  )
})

test('source audit: Task delete/archive server actions never hard-delete Threads, Runs, or chat messages', () => {
  const root = resolve(import.meta.dirname, '../..')
  const forbidden = [
    /\bDELETE\s+FROM\s+(?:threads|agent_runs|run_messages|coordinator_messages)\b/i,
    /\.delete\(\s*(?:threads|agentRuns|runMessages|coordinatorMessages)\s*\)/,
    /\bDELETE\s+FROM\s+issues\b/i,
    /\.delete\(\s*issues\s*\)/,
  ]
  for (const rel of ['app/actions/issue-operations.ts', 'app/actions/issues.ts']) {
    const source = readFileSync(resolve(root, rel), 'utf8')
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${rel} must never cascade-delete Threads/Runs/history (${pattern})`)
    }
  }
})
