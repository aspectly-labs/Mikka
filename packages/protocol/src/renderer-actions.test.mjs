import assert from 'node:assert/strict'
import { test } from 'vitest'
import { cacheReadActions, publishedActions, publishedReadActions, readRendererActions, readRpcActions, rendererActionContract, rendererActionName } from './renderer-actions.mjs'

const rendererBuild = 'a'.repeat(64)

test('accepts only published renderer action names', () => {
  assert.equal(rendererActionName.test('issues.pollIssue'), true)
  assert.equal(rendererActionName.test('task-runs.syncThreadList'), true)
  assert.equal(rendererActionName.test('Issues.pollIssue'), false)
  assert.equal(rendererActionName.test('issues'), false)
})

test('builds the release action contract from compiler inventory', () => {
  const inventory = {
    version: 1,
    target: 'web',
    rendererBuild,
    usedActions: ['issues.pollIssue', 'task-runs.syncThreadList'],
    modules: {
      issues: ['pollIssue'],
      'task-runs': ['syncThreadList'],
    },
  }
  assert.deepEqual(rendererActionContract(inventory), {
    version: 1,
    target: 'web',
    rendererBuild,
    usedActions: ['issues.pollIssue', 'task-runs.syncThreadList'],
    modules: {
      issues: ['pollIssue'],
      'task-runs': ['syncThreadList'],
    },
  })
  assert.deepEqual([...publishedActions(inventory)], ['issues.pollIssue', 'task-runs.syncThreadList'])
})

test('historical cache inventories remain readable without certifying a current renderer', () => {
  const usedActions = ['coordinator.syncCoordinatorChat', 'issues.syncIssueList', 'task-runs.syncThreadList',
    'issues.pollIssue', 'issues.pollIssueActivityPage', 'issues.loadEarlierIssueActivity']
  const manifest = { version: 1, target: 'web', usedActions }
  assert.deepEqual(publishedActions(manifest), new Set(Object.values(cacheReadActions)))
  assert.throws(() => publishedReadActions(manifest), /Every required renderer read/)
})

test('requires all six current renderer reads', () => {
  const manifest = {
    version: 1,
    target: 'web',
    usedActions: Object.values(readRpcActions),
  }
  assert.deepEqual(publishedReadActions(manifest), { ...readRpcActions })
  assert.throws(() => publishedReadActions({
    version: 1,
    target: 'web',
    usedActions: Object.values(readRpcActions).slice(1),
  }), /Every required renderer read/)
  assert.throws(() => publishedReadActions({
    version: 1,
    target: 'web',
    headless: true,
    usedActions: [],
  }))
})

test('rejects unpublished or malformed compiler inventory', () => {
  assert.throws(() => rendererActionContract({
    version: 1,
    target: 'web',
    rendererBuild,
    usedActions: ['issues.missingAction'],
    modules: { issues: ['pollIssue'] },
  }), /absent from the compiler module inventory/)
  assert.throws(() => publishedActions({ version: 1, target: 'web', usedActions: [] }))
  assert.throws(() => publishedActions({ version: 1, target: 'desktop', usedActions: ['issues.pollIssue'] }))
})

test('reads the release-bound action contract only after a legacy manifest 404', async () => {
  const calls = []
  const request = async path => {
    calls.push(path)
    if (path.startsWith('/renderer-manifest.json')) return { status: 404, body: { cancel: async () => {} } }
    return { status: 200, body: { cancel: async () => {} } }
  }
  const response = await readRendererActions(request, '', 'dpl_abc')
  assert.equal(response.status, 200)
  assert.deepEqual(calls, ['/renderer-manifest.json?dpl=dpl_abc', '/renderer-actions.json?dpl=dpl_abc'])

  const legacyCalls = []
  const legacy = await readRendererActions(async path => {
    legacyCalls.push(path)
    return { status: 200, body: { cancel: async () => {} } }
  })
  assert.equal(legacy.status, 200)
  assert.deepEqual(legacyCalls, ['/renderer-manifest.json'])
})

test('published actions retain the compiler evidence and use the same deployment pin on the private-manifest 404', async () => {
  const compiled = { version: 1, target: 'web', rendererBuild: 'b'.repeat(64),
    usedActions: ['issues.pollIssue'], modules: { issues: ['pollIssue', 'unused'] } }
  const contract = rendererActionContract(compiled)
  for (const changed of [{ rendererBuild: 'wrong' }, { modules: {} },
    { modules: { issues: ['pollIssue', 'pollIssue'] } }, { usedActions: ['issues.unregistered'] }]) {
    assert.throws(() => rendererActionContract({ ...compiled, ...changed }))
  }
  const calls = []
  const result = await readRendererActions(async path => {
    calls.push(path)
    return path.includes('renderer-manifest') ? new Response(null, { status: 404 }) : Response.json(contract)
  }, '/mikka', 'abcdef0-1-1')
  assert.deepEqual(calls, ['/mikka/renderer-manifest.json?dpl=abcdef0-1-1', '/mikka/renderer-actions.json?dpl=abcdef0-1-1'])
  assert.deepEqual(await result.json(), contract)
  for (const status of [200, 401, 403, 500]) {
    let count = 0
    assert.equal((await readRendererActions(async () => { count++; return new Response(null, { status }) })).status, status)
    assert.equal(count, 1)
  }
})
