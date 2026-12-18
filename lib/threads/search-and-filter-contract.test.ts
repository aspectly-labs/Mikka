import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FORBIDDEN_THREAD_FILTER_KEYS,
  filterAndOrderThreads,
  parseThreadSearchFilter,
  type SearchableThreadItem,
} from './search-and-filter-contract'

const WS_A = 'a0000000-0000-4000-8000-000000000001'
const WS_B = 'b0000000-0000-4000-8000-000000000002'
const ENV_1 = 'c0000000-0000-4000-8000-000000000003'
const BOT_1 = 'd0000000-0000-4000-8000-000000000004'
const TASK_1 = 'e0000000-0000-4000-8000-000000000005'
const T1 = '10000000-0000-4000-8000-000000000001'
const T2 = '20000000-0000-4000-8000-000000000002'
const T3 = '30000000-0000-4000-8000-000000000003'
const T4 = '40000000-0000-4000-8000-000000000004'

test('parseThreadSearchFilter rejects retired projectId and internal runId/runStatus keys fail-closed', () => {
  for (const key of FORBIDDEN_THREAD_FILTER_KEYS) {
    const res = parseThreadSearchFilter({ workspaceId: WS_A, [key]: ENV_1 })
    assert.equal(res.ok, false, `must reject ${key}`)
    if (!res.ok) assert.deepEqual(res.forbiddenKeys, [key])
  }

  const valid = parseThreadSearchFilter({
    workspaceId: WS_A.toUpperCase(),
    query: '  Deploy  ',
    environmentId: ENV_1.toUpperCase(),
    botId: BOT_1.toUpperCase(),
    statuses: ['working', 'working', 'needs_you'],
    taskId: null,
    limit: 20,
  })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.equal(valid.filter.workspaceId, WS_A)
    assert.equal(valid.filter.query, 'deploy')
    assert.equal(valid.filter.environmentId, ENV_1)
    assert.equal(valid.filter.botId, BOT_1)
    assert.deepEqual(valid.filter.statuses, ['working', 'needs_you'])
    assert.equal(valid.filter.taskId, null)
    assert.equal(valid.filter.includeArchived, false)
  }
})

test('filterAndOrderThreads isolates workspaces, gates archived threads, filters by Environment/Bot/Task, and paginates by threadId cursor', () => {
  const dataset: SearchableThreadItem[] = [
    { threadId: T1, workspaceId: WS_A, environmentId: ENV_1, botId: BOT_1, taskId: null, title: 'Fix deploy script', status: 'working', updatedAt: '2026-12-06T12:00:00.000Z' },
    { threadId: T2, workspaceId: WS_A, environmentId: ENV_1, botId: BOT_1, taskId: TASK_1, title: 'Deploy docs update', status: 'done', updatedAt: '2026-12-06T12:05:00.000Z' },
    { threadId: T3, workspaceId: WS_A, environmentId: ENV_1, botId: BOT_1, taskId: null, title: 'Old deploy archive', status: 'archived', updatedAt: '2026-12-06T12:10:00.000Z' },
    { threadId: T4, workspaceId: WS_B, environmentId: ENV_1, botId: BOT_1, taskId: null, title: 'Foreign workspace deploy', status: 'working', updatedAt: '2026-12-06T12:15:00.000Z' },
  ]

  // Default excludes archived and foreign workspace; paginates with limit=1
  const parsed1 = parseThreadSearchFilter({ workspaceId: WS_A, query: 'deploy', environmentId: ENV_1, botId: BOT_1, limit: 1 })
  assert.equal(parsed1.ok, true)
  if (!parsed1.ok) return
  const page1 = filterAndOrderThreads(parsed1.filter, dataset)
  assert.deepEqual(page1.items.map(item => item.threadId), [T2])
  assert.deepEqual(page1.nextCursor, { updatedAt: '2026-12-06T12:05:00.000Z', threadId: T2 })

  // Follow cursor to get T1, no more pages
  const parsed2 = parseThreadSearchFilter({ workspaceId: WS_A, query: 'deploy', environmentId: ENV_1, botId: BOT_1, limit: 1, cursor: page1.nextCursor! })
  assert.equal(parsed2.ok, true)
  if (!parsed2.ok) return
  const page2 = filterAndOrderThreads(parsed2.filter, dataset)
  assert.deepEqual(page2.items.map(item => item.threadId), [T1])
  assert.equal(page2.nextCursor, null)

  // includeArchived: true + taskId: null returns standalone T3 and T1
  const parsed3 = parseThreadSearchFilter({ workspaceId: WS_A, taskId: null, includeArchived: true })
  assert.equal(parsed3.ok, true)
  if (!parsed3.ok) return
  const standalone = filterAndOrderThreads(parsed3.filter, dataset)
  assert.deepEqual(standalone.items.map(item => item.threadId), [T3, T1])
})
