import assert from 'node:assert/strict'
import test from 'node:test'
import { installedClient, needsOfficialUi } from './official-ui.mjs'

const owner = crypto.randomUUID()
const workspace = { id: crypto.randomUUID(), name: 'Desktop', kind: 'team' }
const account = {
  currentAccountId: owner, workspace,
  accounts: [{ id: owner, email: 'owner@example.test', choices: [workspace] }],
}

test('desktop waits for native identity before reading account data and rejects a different owner', { skip: needsOfficialUi }, async t => {
  const pending = Promise.withResolvers()
  const session = t.mock.fn(() => pending.promise)
  const { api } = await installedClient(t, { session })
  const reading = api.account()
  assert.equal(session.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 0)
  const requests = []
  globalThis.fetch = async (path, init) => {
    requests.push({ path, init })
    return Response.json(account)
  }
  pending.resolve({ user: { id: owner } })
  assert.deepEqual(await reading, account)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, '/mikka/api/workspace/switcher')
  assert.equal(requests[0].init.credentials, 'omit')
  assert.deepEqual(requests[0].init.headers, { 'X-Mikka-Api-Version': '1' })
  session.mock.mockImplementation(async () => ({ user: { id: crypto.randomUUID() } }))
  await assert.rejects(api.account(), { status: 409 })
})

test('signed-out, failed and missing preload sessions never fall back to a browser request', { skip: needsOfficialUi }, async t => {
  const host = { session: async () => null }
  const { api } = await installedClient(t, host)
  assert.equal(await api.account(), null)
  host.session = async () => { throw new Error('native session unavailable') }
  await assert.rejects(api.account(), /native session unavailable/)
  window.mikka = undefined
  await assert.rejects(api.account(), { status: 503 })
  assert.equal(fetch.mock.callCount(), 0)
})

test('foreign documents cannot activate the bundled bridge and web uses same-origin cookies', { skip: needsOfficialUi }, async t => {
  const session = t.mock.fn()
  const { api } = await installedClient(t, { session }, 'mikka://other/mikka/')
  await assert.rejects(api.account(), { status: 503 })
  assert.equal(fetch.mock.callCount(), 0)
  globalThis.location = new URL('https://example.test/mikka/')
  globalThis.fetch = t.mock.fn(async () => Response.json(account))
  assert.deepEqual(await api.account(), account)
  assert.equal(fetch.mock.calls[0].arguments[1].credentials, 'same-origin')
  assert.equal(session.mock.callCount(), 0)
})

test('sign-in, registration and logout stay on the native bridge', { skip: needsOfficialUi }, async t => {
  const unsubscribe = t.mock.fn()
  const host = {
    session: async () => ({ user: { id: owner } }),
    onSessionChanged: t.mock.fn(() => unsubscribe),
    signInEmail: t.mock.fn(async () => null),
    signIn: t.mock.fn(async () => {}),
    signOut: t.mock.fn(async () => {}),
  }
  const { api, registerFromDesktop, onDesktopSessionChanged } = await installedClient(t, host)
  const listener = t.mock.fn()
  const stop = onDesktopSessionChanged(listener)
  assert.deepEqual(host.onSessionChanged.mock.calls[0].arguments, [listener])
  stop()
  assert.equal(unsubscribe.mock.callCount(), 1)
  assert.equal(await api.authenticate('owner@example.test', 'fixture'), owner)
  assert.deepEqual(host.signInEmail.mock.calls[0].arguments, [{ email: 'owner@example.test', password: 'fixture' }])
  await registerFromDesktop(true)
  assert.deepEqual(host.signIn.mock.calls[0].arguments, [{ mode: 'sign-up', next: '/', addAccount: true }])
  await api.signOut()
  assert.equal(host.signOut.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 0)
})
