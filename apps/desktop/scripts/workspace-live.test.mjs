import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { installedClient, needsOfficialUi } from './official-ui.mjs'

const workspace = crypto.randomUUID()
const handle = () => ({ id: crypto.randomUUID(), expiresAt: Date.now() + 90_000 })

async function fixture(t, prepare) {
  const listeners = new Set()
  const calls = []
  const live = {
    async prepare(id) { calls.push(['prepare', id]); return prepare(id) },
    onEvent(listener) {
      calls.push(['subscribe'])
      listeners.add(listener)
      return () => { calls.push(['unsubscribe']); listeners.delete(listener) }
    },
    async connect(id) { calls.push(['connect', id]) },
    async close(id) { calls.push(['close', id]) },
    async send(id, message) { calls.push(['send', id, message]) },
  }
  const connections = new Set()
  t.after(async () => {
    for (const release of connections) release()
    await setImmediate()
  })
  const { watchWorkspace } = await installedClient(t, { live })
  const refresh = t.mock.fn()
  const status = []
  const start = id => {
    const release = watchWorkspace(id, refresh, value => status.push(value))
    connections.add(release)
    return () => { connections.delete(release); release() }
  }
  const request = fetch
  t.after(() => assert.equal(request.mock.callCount(), 0, 'the renderer must not request a remote live ticket'))
  return { calls, start, status, refresh, listeners }
}

test('only the active local handle can refresh workspace data and releasing it cancels pending events', { skip: needsOfficialUi }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const current = handle()
  const { calls, start, status, refresh, listeners } = await fixture(t, () => current)
  const stop = start(workspace)
  await setImmediate()
  assert.deepEqual(calls, [['prepare', workspace], ['subscribe'], ['connect', current.id]])
  const [receive] = listeners.keys()
  receive({ id: 'foreign', type: 'open' })
  assert.equal(refresh.mock.callCount(), 0)
  receive({ id: current.id, type: 'open' })
  assert.deepEqual(status, ['connecting', 'connected'])
  assert.deepEqual(refresh.mock.calls[0].arguments, [[]])
  const message = data => receive({ id: current.id, type: 'message', data })
  const event = { kind: 'issue', id: workspace, rev: 2 }
  message(JSON.stringify(event))
  message(JSON.stringify({ ...event, rev: 1 }))
  message('malformed')
  t.mock.timers.tick(100)
  assert.deepEqual(refresh.mock.calls[1].arguments, [[event]])
  t.mock.timers.tick(29_900)
  assert.deepEqual(calls[3], ['send', current.id, 'ping'])
  message(JSON.stringify({ ...event, rev: 3 }))
  stop()
  receive({ id: current.id, type: 'open' })
  assert.equal(listeners.size, 0)
  t.mock.timers.tick(90_000)
  assert.deepEqual(calls.slice(4), [['unsubscribe'], ['close', current.id]])
  assert.equal(refresh.mock.callCount(), 2)
})

test('a late preparation is closed before connection and cannot replace the next workspace', { skip: needsOfficialUi }, async t => {
  const pending = Promise.withResolvers()
  const old = handle()
  const next = handle()
  const { calls, start, listeners } = await fixture(t, id => id === workspace ? pending.promise : next)
  const leave = start(workspace)
  leave()
  const other = crypto.randomUUID()
  const stop = start(other)
  await setImmediate()
  pending.resolve(old)
  await setImmediate()
  assert.deepEqual(calls, [
    ['prepare', workspace], ['prepare', other], ['subscribe'], ['connect', next.id], ['close', old.id],
  ])
  assert.equal(listeners.size, 1)
  stop()
  assert.equal(listeners.size, 0)
  assert.deepEqual(calls.at(-1), ['close', next.id])
})

test('no local ticket leaves the workspace unavailable without refreshing or opening a socket', { skip: needsOfficialUi }, async t => {
  const { calls, start, status, refresh, listeners } = await fixture(t, () => null)
  start(workspace)
  await setImmediate()
  assert.deepEqual(status, ['connecting', 'unavailable'])
  assert.equal(refresh.mock.callCount(), 0)
  assert.deepEqual(calls, [['prepare', workspace]])
  assert.equal(listeners.size, 0)
})

test('401/403 revocation marks unavailable and triggers refresh([]) without opening a socket', { skip: needsOfficialUi }, async t => {
  let code = 401
  const { calls, start, status, refresh, listeners } = await fixture(t, () => ({ status: code }))
  for (code of [401, 403]) {
    const stop = start(workspace)
    await setImmediate()
    stop()
  }
  assert.deepEqual(status, ['connecting', 'unavailable', 'connecting', 'unavailable'])
  assert.deepEqual(refresh.mock.calls.map(c => c.arguments), [[[]], [[]]])
  assert.deepEqual(calls, [['prepare', workspace], ['prepare', workspace]])
  assert.equal(listeners.size, 0)
})

test('transient prepare failure enters offline and retries with backoff', { skip: needsOfficialUi }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, start, status, refresh, listeners } = await fixture(t, async () => { throw new Error('desktop_request_failed') })
  const stop = start(workspace)
  await setImmediate()
  assert.deepEqual(status, ['connecting', 'offline'])
  assert.equal(refresh.mock.callCount(), 0)
  t.mock.timers.tick(1_000)
  await setImmediate()
  stop()
  assert.deepEqual(calls, [['prepare', workspace], ['prepare', workspace]])
  assert.deepEqual(status, ['connecting', 'offline', 'connecting', 'offline'])
  assert.equal(listeners.size, 0)
})
