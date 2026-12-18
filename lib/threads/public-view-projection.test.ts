import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FORBIDDEN_PUBLIC_RUN_KEYS,
  assertNoInternalRunLeak,
  findInternalRunLeaks,
  projectPublicThreadView,
  publicThreadViewSchema,
} from './public-view-projection'

const WORKSPACE_ID = 'a0000000-0000-4000-8000-000000000001'
const THREAD_ID = 'b0000000-0000-4000-8000-000000000002'
const BOT_ID = 'c0000000-0000-4000-8000-000000000003'
const ENV_ID = 'd0000000-0000-4000-8000-000000000004'
const RUN_ID = 'e0000000-0000-4000-8000-000000000005'
const TASK_ID = 'f0000000-0000-4000-8000-000000000006'
const PROJECT_ID = '10000000-0000-4000-8000-000000000007'

test('projectPublicThreadView strips internal Run/Project fields and converges external identity onto threadId', () => {
  const projected = projectPublicThreadView({
    threadId: THREAD_ID.toUpperCase(),
    rootRunId: RUN_ID,
    runId: RUN_ID,
    latestRunId: RUN_ID,
    continuesRunId: RUN_ID,
    workspaceId: WORKSPACE_ID,
    botId: BOT_ID,
    environmentId: ENV_ID,
    issueId: TASK_ID,
    projectId: PROJECT_ID,
    title: 'Investigate CI latency',
    kind: 'work',
    statusInput: { run: { status: 'running' } },
    createdAt: new Date('2026-12-06T10:00:00.000Z'),
    updatedAt: '2026-12-06T10:05:00.000Z',
  })

  assert.deepEqual(projected, {
    threadId: THREAD_ID,
    workspaceId: WORKSPACE_ID,
    botId: BOT_ID,
    environmentId: ENV_ID,
    taskId: TASK_ID,
    title: 'Investigate CI latency',
    kind: 'work',
    status: 'working',
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:05:00.000Z',
  })

  for (const forbidden of FORBIDDEN_PUBLIC_RUN_KEYS) {
    assert.equal(Object.hasOwn(projected, forbidden), false, `DTO must not expose ${forbidden}`)
  }
  assert.deepEqual(findInternalRunLeaks(projected), [])
})

test('projectPublicThreadView supports standalone task-less Threads and rootRunId migration fallback', () => {
  const standalone = projectPublicThreadView({
    rootRunId: THREAD_ID,
    workspaceId: WORKSPACE_ID,
    statusInput: { run: { status: 'queued' } },
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:02:00.000Z',
  })

  assert.equal(standalone.threadId, THREAD_ID)
  assert.equal(standalone.taskId, null)
  assert.equal(standalone.botId, null)
  assert.equal(standalone.environmentId, null)
  assert.equal(standalone.status, 'waiting')
  assert.equal(Object.hasOwn(standalone, 'rootRunId'), false)
})

test('publicThreadViewSchema and assertNoInternalRunLeak fail closed on leaked runId/rootRunId/projectId', () => {
  const base = {
    threadId: THREAD_ID,
    workspaceId: WORKSPACE_ID,
    botId: null,
    environmentId: null,
    taskId: null,
    title: null,
    kind: 'work' as const,
    status: 'done' as const,
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
  }

  assert.equal(publicThreadViewSchema.safeParse(base).success, true)
  assert.equal(publicThreadViewSchema.safeParse({ ...base, runId: RUN_ID }).success, false)
  assert.equal(publicThreadViewSchema.safeParse({ ...base, rootRunId: THREAD_ID }).success, false)
  assert.equal(publicThreadViewSchema.safeParse({ ...base, projectId: PROJECT_ID }).success, false)

  // Deep leak detection catches nested objects and arrays
  const nested = { items: [{ threadId: THREAD_ID, meta: { latestRunId: RUN_ID, runs: [] } }] }
  assert.deepEqual(findInternalRunLeaks(nested), ['items[0].meta.latestRunId', 'items[0].meta.runs'])
  assert.throws(() => assertNoInternalRunLeak(nested), /leaked forbidden internal key/)

  // Missing threadId and rootRunId fails closed
  assert.throws(() => projectPublicThreadView({
    runId: RUN_ID,
    workspaceId: WORKSPACE_ID,
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
  }))
})
