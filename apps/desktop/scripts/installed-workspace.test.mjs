import assert from 'node:assert/strict'
import test from 'node:test'
import { installedClient, needsOfficialUi } from './official-ui.mjs'

const owner = crypto.randomUUID()
const workspace = crypto.randomUUID()
const account = { currentAccountId: owner, workspace: { id: workspace } }

async function sessionFixture(t) {
  const { createSessionClient, api } = await installedClient(t, {})
  const client = createSessionClient()
  // Keep the cache alive for the whole test. Only an explicit reset can remove its entries.
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, gcTime: Infinity }, mutations: { gcTime: Infinity } })
  t.after(() => client.clear())
  return { api, client }
}

test('workspace selection sends only the versioned local RPC and the selected account', { skip: needsOfficialUi }, async t => {
  const { api } = await installedClient(t, {})
  const key = crypto.randomUUID()
  globalThis.fetch = t.mock.fn(async () => Response.json({
    version: 1, ok: true, result: { ok: true, data: { workspaceId: workspace } },
  }))
  await api.switchWorkspace(workspace, owner, key)
  assert.equal(fetch.mock.callCount(), 1)
  const [path, init] = fetch.mock.calls[0].arguments
  assert.equal(path, '/mikka/api/desktop/rpc')
  assert.equal(init.method, 'POST')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.cache, 'no-store')
  assert.deepEqual(init.headers, { 'X-Mikka-Api-Version': '1', 'Content-Type': 'application/json', 'Idempotency-Key': key })
  assert.deepEqual(JSON.parse(init.body), { version: 1, action: 'workspace.switchWorkspace', args: [{ workspaceId: workspace, accountId: owner }] })
})

test('session and workspace changes discard cached reads, pending writes and late results', { skip: needsOfficialUi }, async t => {
  const { client } = await sessionFixture(t)
  for (const next of [null, { ...account, currentAccountId: crypto.randomUUID() }, { ...account, workspace: { id: crypto.randomUUID() } }]) {
    client.setQueryData(['account'], account)
    client.setQueryData(['draft'], 'old workspace')
    client.getMutationCache().build(client, { mutationKey: ['edit'] })
    client.setQueryData(['account'], { ...account })
    assert.equal(client.getQueryData(['draft']), 'old workspace')
    const pending = Promise.withResolvers()
    const reading = client.fetchQuery({ queryKey: ['thread'], queryFn: () => pending.promise })
    client.setQueryData(['account'], next)
    pending.resolve('late response')
    await assert.rejects(reading)
    assert.deepEqual(client.getQueryData(['account']), next)
    assert.equal(client.getQueryData(['draft']), undefined)
    assert.equal(client.getQueryData(['thread']), undefined)
    assert.equal(client.getMutationCache().getAll().length, 0)
  }
})

test('a refused operation keeps a live session while confirmed expiry clears it', { skip: needsOfficialUi }, async t => {
  const { api, client } = await sessionFixture(t)
  client.setQueryData(['account'], account)
  client.setQueryData(['draft'], 'private')
  for (const active of [true, false]) {
    globalThis.fetch = async () => Response.json({ error: { code: 'denied' } }, {
      status: 401, headers: active ? { 'x-mikka-session-active': '1' } : {},
    })
    await assert.rejects(client.fetchQuery({ queryKey: ['bots'], queryFn: () => api.bots(workspace) }), { status: 401, sessionActive: active })
    assert.deepEqual(client.getQueryData(['account']), active ? account : null)
    assert.equal(client.getQueryData(['draft']), active ? 'private' : undefined)
  }
})

test('a native write is never replayed or signed out on a refused operation', { skip: needsOfficialUi }, async t => {
  const { api, client } = await sessionFixture(t)
  client.setQueryData(['account'], account)
  client.setQueryData(['draft'], 'private')
  for (const [status, code] of [[403, 'workspaceAccessDenied'], [404, 'not_found'], [401, 'desktop_session_expired']]) {
    globalThis.fetch = t.mock.fn(async () => Response.json({ error: { code } }, {
      status, headers: status === 401 ? { 'x-mikka-session-active': '1' } : {},
    }))
    const write = client.getMutationCache().build(client, { mutationFn: () => api.switchWorkspace(workspace, owner) })
    await assert.rejects(write.execute(), { code, status, sessionActive: status === 401 })
    assert.equal(fetch.mock.callCount(), 1)
    assert.deepEqual(client.getQueryData(['account']), account)
    assert.equal(client.getQueryData(['draft']), 'private')
  }
})

test('cookie-bound web RPCs reject a stale response only after its body arrives', { skip: needsOfficialUi }, async t => {
  const { api } = await installedClient(t, undefined, 'https://site.test/mikka')
  const reading = Promise.withResolvers(), body = Promise.withResolvers()
  const old = new Response()
  old.text = () => { reading.resolve(); return body.promise }
  const key = Symbol.for('mikka.web.server-transport')
  globalThis[key] = () => true
  t.after(() => { delete globalThis[key] })
  globalThis.fetch = t.mock.fn(async (path, init) => {
    assert.equal(path, '/mikka/api/rpc')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(new Headers(init.headers).get('x-mikka-rpc'), '1')
    assert.equal(new Headers(init.headers).has('authorization'), false)
    const { action, args } = JSON.parse(init.body)
    if (action === 'bots.listBotsForWorkspace') return old
    assert.equal(action, 'workspace.switchWorkspace')
    return Response.json({ version: 1, ok: true, result: { ok: true, data: { workspaceId: args[0] } } })
  })
  await api.switchWorkspace(workspace)
  const stale = assert.rejects(api.bots(workspace), { status: 409, code: 'web_connection_session_changed' })
  await reading.promise
  globalThis[key] = response => response !== old
  const next = crypto.randomUUID()
  assert.deepEqual(await api.switchWorkspace(next), { ok: true, data: { workspaceId: next } })
  body.resolve(JSON.stringify({ version: 1, ok: true, result: [] }))
  await stale
  assert.equal(fetch.mock.callCount(), 3)
})
