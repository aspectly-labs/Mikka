import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { WorkspaceError } from '../lib/workspace-error'

// 设置 › 模型 actions (decision 2026-11-27-1740): a person's key is never shared into a
// workspace. The hosted page's one-release `share: true` adds a key the workspace owns,
// and only a team workspace's admin may do it or manage that key; the retired move
// answers apiKeySharingRetired and changes nothing. The store is real elsewhere
// (tests/model-api-keys.db.test.ts); this suite pins who the actions hand it.
const team = { id: '10000000-0000-4000-8000-000000000001', name: 'Fixture team', kind: 'team' as const }
const personal = { id: '10000000-0000-4000-8000-000000000002', name: 'Mine', kind: 'personal' as const }
const workspaceKeyId = '10000000-0000-4000-8000-000000000003', ownKeyId = '10000000-0000-4000-8000-000000000004'
let context = { workspace: team as { id: string; name: string; kind: 'team' | 'personal' }, role: 'admin' }
const calls: { name: string; owner: unknown; options?: unknown }[] = []

mock.module('@/lib/issue-access', { namedExports: { requireUser: async () => ({ id: 'alice' }) } })
mock.module('@/lib/workspace-access', { namedExports: { loadWorkspaceContext: async () => context, WorkspaceError } })
mock.module('@/lib/fresh-session', { namedExports: { withFreshSession: (fn: () => unknown) => fn() } })
mock.module('@/lib/db', { namedExports: { pool: {} } })
mock.module('@/lib/model-api-keys', { namedExports: {
  addApiKey: async (_pool: unknown, owner: unknown, _input: unknown, options?: unknown) => { calls.push({ name: 'add', owner, options }); return { id: 'new' } },
  updateApiKey: async (_pool: unknown, owner: unknown) => { calls.push({ name: 'update', owner }) },
  removeApiKey: async (_pool: unknown, owner: unknown) => { calls.push({ name: 'remove', owner }); return { removed: true } },
  refreshApiKeyModels: async (_pool: unknown, owner: unknown) => { calls.push({ name: 'refresh', owner }) },
  refreshApiKeyDaybreak: async (_pool: unknown, owner: unknown) => { calls.push({ name: 'daybreak', owner }); return { access: { granted: [] }, key: {} } },
  setApiKeyFeatures: async (_pool: unknown, owner: unknown) => { calls.push({ name: 'features', owner }) },
  setApiKeyAfterQuota: async () => {},
  setApiKeyWebSearch: async (_pool: unknown, owner: string, on: boolean) => { calls.push({ name: 'webSearch', owner, options: on }) },
  apiKeyOwnerOf: async (_pool: unknown, id: string) => id === workspaceKeyId ? { ownerId: null, workspaceId: team.id } : id === ownKeyId ? { ownerId: 'alice', workspaceId: null } : null,
  listApiKeys: async (_pool: unknown, _owner: string, workspace: unknown, admin: boolean) => {
    calls.push({ name: 'list', owner: workspace, options: admin })
    return { keys: [], sharedKeys: [], canShare: admin, apiKeyAfterQuota: true }
  },
} })
const actions = await import('../app/actions/model-api-keys')
const as = (workspace: typeof context.workspace, role: string) => { context = { workspace, role }; calls.length = 0 }

test('share:true from an admin adds a key the workspace owns, recording who added it', async () => {
  as(team, 'admin')
  assert.deepEqual(await actions.createApiKey({ provider: 'deepseek', apiKey: 'fixture' }, team.id, { share: true }), { id: 'new' })
  assert.deepEqual(calls, [{ name: 'add', owner: { workspaceId: team.id }, options: { addedBy: 'alice' } }])
})

test('a member who is not an admin cannot add a workspace key; a personal workspace has none', async () => {
  as(team, 'member')
  assert.deepEqual(await actions.createApiKey({ provider: 'deepseek', apiKey: 'fixture' }, team.id, { share: true }), { error: 'workspaceAccessDenied' })
  as(personal, 'admin')
  assert.deepEqual(await actions.createApiKey({ provider: 'deepseek', apiKey: 'fixture' }, personal.id, { share: true }), { error: 'validationGeneric' })
  assert.deepEqual(calls, [])
})

test('without share the key is the person\'s own, whatever their role', async () => {
  as(team, 'member')
  await actions.createApiKey({ provider: 'deepseek', apiKey: 'fixture' }, team.id)
  assert.deepEqual(calls, [{ name: 'add', owner: 'alice', options: undefined }])
})

test('the workspace key is managed by its admins; a member is refused and own keys stay the person\'s', async () => {
  as(team, 'admin')
  await actions.updateApiKey(workspaceKeyId, { name: 'Team' }, team.id)
  await actions.deleteApiKey(workspaceKeyId, team.id)
  await actions.refetchApiKeyModels(workspaceKeyId, team.id)
  await actions.updateApiKeyFeatures(workspaceKeyId, { thinking: false }, team.id)
  assert.deepEqual(calls.filter(call => call.name !== 'list').map(call => [call.name, call.owner]),
    ['update', 'remove', 'refresh', 'features'].map(name => [name, { workspaceId: team.id }]))
  as(team, 'member')
  assert.deepEqual(await actions.deleteApiKey(workspaceKeyId, team.id), { error: 'workspaceAccessDenied' })
  assert.deepEqual(await actions.updateApiKey(workspaceKeyId, { name: 'Mine' }, team.id), { error: 'workspaceAccessDenied' })
  await actions.deleteApiKey(ownKeyId, team.id)
  assert.deepEqual(calls, [{ name: 'remove', owner: 'alice' }])
})

test('only team admins can manage workspace connections from the settings page', async () => {
  for (const [workspace, role, admin] of [[team, 'admin', true], [team, 'member', false], [personal, 'admin', false]] as const) {
    as(workspace, role)
    await actions.getApiKeys(workspace.id)
    assert.deepEqual(calls, [{ name: 'list', owner: workspace, options: admin }])
  }
})

test('moving a key between a person and the workspace is retired', async () => {
  for (const shared of [true, false]) {
    as(team, 'admin')
    assert.deepEqual(await actions.updateApiKeyShare({ id: ownKeyId, shared }, team.id), { error: 'apiKeySharingRetired' })
    assert.deepEqual(calls, [])
  }
})


test('setting Web Search from any authorized workspace changes the signed-in account preference only', async () => {
  as(team, 'member')
  await actions.updateApiKeyWebSearch(true, team.id)
  assert.deepEqual(calls.filter(call => call.name !== 'list'), [{ name: 'webSearch', owner: 'alice', options: true }])
  as(personal, 'admin')
  await actions.updateApiKeyWebSearch(false, personal.id)
  assert.deepEqual(calls.filter(call => call.name !== 'list'), [{ name: 'webSearch', owner: 'alice', options: false }])
})

test('provider tests expose model ids only and reject invalid endpoints without sending a request', async t => {
  as(team, 'member')
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: [{ id: 'model-a', service_tiers: ['priority'] }, { id: 'model-a' }, { id: '' }],
  }))
  const apiKey = randomUUID()
  assert.deepEqual(await actions.testApiKey({ provider: 'openai', apiKey }, team.id), { ok: true, models: ['model-a'] })
  assert.deepEqual(await actions.detectProtocol({ apiKey, baseUrl: 'https://127.0.0.1' }, team.id), {
    error: 'apiKeyBaseUrlInvalid',
  })
  assert.equal(request.mock.callCount(), 1)
  assert.deepEqual(calls, [])
})

test('the read-only provider test bounds streamed bytes, rejects redirects and closes every request', async t => {
  as(team, 'member')
  const responses = [
    Response.json({ data: [], padding: '界'.repeat(700_000) }),
    new Response('{'),
    new Response(null, { status: 302, headers: { location: 'https://other.example.com' } }),
    new Response(null, { status: 403 }),
  ]
  const requests: RequestInit[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(init)
    return responses.shift()!
  })
  const input = { provider: 'openai', apiKey: randomUUID() }
  for (const error of ['apiKeyUnverifiable', 'apiKeyUnverifiable', 'apiKeyUnverifiable', 'apiKeyInvalid']) {
    assert.deepEqual(await actions.testApiKey(input, team.id), { error })
  }
  assert.equal(requests.length, 4)
  for (const request of requests) {
    assert.equal(request.method ?? 'GET', 'GET')
    assert.equal(request.redirect, 'manual')
    assert.equal(request.signal?.aborted, true)
  }
  assert.deepEqual(calls, [])
})
