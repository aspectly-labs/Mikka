import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { needsOfficialUi, officialCheckout } from '../../scripts/official-ui-tree.mjs'

test('the official Web observer negotiates revisions and only forwards new valid keys', { skip: needsOfficialUi }, async t => {
  const file = join(officialCheckout!, 'packages/client/src/live.ts')
  const { watchWorkspace } = await import(pathToFileURL(file).href)
  const workspace = crypto.randomUUID()
  const key = { kind: 'issue_list', id: workspace, rev: 3 }
  const ticket = { url: 'wss://gateway.invalid/live', protocol: 'fixture', expiresAt: Date.now() + 600_000 }
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json(ticket))
  const socket = { onopen: () => {}, onmessage: (_event: { data: string }) => {}, close: t.mock.fn() }
  const connect = t.mock.method(globalThis, 'WebSocket', function () { return socket })
  const refresh = t.mock.fn()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } })
  const stop = watchWorkspace(workspace, refresh, () => {})
  try {
    await new Promise(resolve => setImmediate(resolve))
    const [path, init] = request.mock.calls[0].arguments
    assert.equal(path, '/mikka/api/live/ticket?workspace=' + workspace)
    assert.equal(init?.method, 'GET')
    assert.equal(init?.credentials, 'same-origin')
    const [url, protocol] = connect.mock.calls[0].arguments
    assert.equal(String(url), ticket.url + '?revisions=1')
    assert.equal(protocol, ticket.protocol)
    socket.onopen()
    const push = (frame: unknown) => socket.onmessage({ data: JSON.stringify(frame) })
    push({ ...key, rev: 5, extra: true })
    push({ ...key, id: 'invalid' })
    push(key)
    t.mock.timers.tick(100)
    push(key)
    push({ ...key, rev: 2 })
    t.mock.timers.tick(100)
    assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[[]], [[key]]])
    push({ ...key, rev: 4 })
  } finally {
    stop()
    Reflect.deleteProperty(globalThis, 'window')
  }
  t.mock.timers.tick(100)
  assert.equal(socket.close.mock.callCount(), 1)
  assert.equal(refresh.mock.callCount(), 2, 'teardown drops the pending refresh')
})

test('bot chat and issue threads invalidate only their own workspace queries', { skip: needsOfficialUi }, async () => {
  const file = join(officialCheckout!, 'packages/patterns/src/liveInvalidation.ts')
  const { refreshWorkspaceQueries } = await import(pathToFileURL(file).href)
  const { QueryClient } = createRequire(file)('@tanstack/react-query')
  for (const [key, kind] of [['chat', 'bot_chat'], ['issueThreads', 'issue_threads']]) {
    const client = new QueryClient()
    const own = ['owner', key, 'issue'], other = ['other', key, 'issue']
    client.setQueryData(own, null)
    client.setQueryData(other, null)
    await refreshWorkspaceQueries(client, 'owner', 'workspace', [{ kind, id: 'issue' }])
    assert.equal(client.getQueryState(own).isInvalidated, true)
    assert.equal(client.getQueryState(other).isInvalidated, false)
  }
})
