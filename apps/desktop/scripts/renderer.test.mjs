import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { Window } from 'happy-dom'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { actionReferences, actionSignatures } from '@mikka/renderer-build'
import { compileApplication } from '@mikka/frontend/scripts/application-test-build'
import { needsOfficialUi, officialRenderer, officialUiResolution } from './official-ui.mjs'

const repository = fileURLToPath(new URL('../../..', import.meta.url))
const renderer = join(repository, 'apps/desktop/src/renderer')
let imports = 0
async function moduleFrom({ entry, source, plugins = [], defines = {} }) {
  const result = await build({
    absWorkingDir: repository, ...(entry ? { entryPoints: [join(renderer, entry)] } : { stdin: { contents: source, sourcefile: 'renderer-contract-test.ts', resolveDir: repository, loader: 'ts' } }),
    write: false, bundle: true, format: 'esm', platform: 'browser', target: 'es2023',
    tsconfig: join(repository, 'apps/desktop/tsconfig.renderer.json'),
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.MIKKA_BASE_PATH': '"/mikka"', 'process.env': '{}', ...defines }, plugins,
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${++imports}`)
}

async function browser(callback) {
  const window = new Window({ url: 'mikka://app/mikka/en' })
  const saved = new Map()
  for (const key of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'Event', 'MessageEvent', 'CloseEvent']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value: key === 'window' ? window : key === 'document' ? window.document : window[key], configurable: true, writable: true })
  }
  saved.set('fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch'))
  try { return await callback(window) }
  finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]
    await window.happyDOM.close()
  }
}

test('local routing preserves workspace history state, locale, query and fragment without treating opaque origins as equal', () => browser(async window => {
  const navigation = await moduleFrom({ entry: 'location.ts' })
  const external = []
  window.mikka = { app: { openExternal: async url => { external.push(url) } } }
  navigation.installNavigation()
  window.history.replaceState({ mikkaEntry: { index: 3, task: { start: 1, doc: 'document', list: true } }, untouched: 'retained' }, '', '/mikka')
  const state = window.history.state
  navigation.navigate({ pathname: '/settings', query: { section: 'models', workspace: 'own' }, hash: 'preferred' }, false, { scroll: false, locale: 'en' }, true)
  assert.equal(window.location.href, 'mikka://app/mikka/settings?section=models&workspace=own#preferred')
  assert.equal(navigation.localeOf(), 'en')
  assert.deepEqual(window.history.state, state)
  assert.equal(navigation.withoutLocale('/mikka/en/settings'), '/settings')
  assert.equal(navigation.localeOf('/mikka/en/settings'), 'en')
  assert.equal(navigation.localeHref('/mikka/en/?bot=one', 'zh-CN'), '/?bot=one')
  assert.equal(navigation.isClientRoute(new URL('mikka://app/mikka')), true)
  assert.equal(navigation.isClientRoute(new URL('mikka://other/mikka')), false)
  for (const path of ['/mikka/api/desktop/return?state=fixture', '/mikka/api/rpc', '/mikka/v1/devices', '/mikka/.well-known/oauth-authorization-server']) {
    assert.equal(navigation.isClientRoute(new URL(path, window.location.href)), false)
  }
  for (const path of ['/mikka/settings?section=models', '/mikka/a/shared-fixture', '/mikka/w/fixture-workspace', '/mikka/fixture-workspace']) {
    assert.equal(navigation.isClientRoute(new URL(path, window.location.href)), true)
  }
  const before = window.location.href
  navigation.navigate('https://example.test/help')
  assert.equal(window.location.href, before)
  assert.deepEqual(external, ['https://example.test/help'])
}))

test('action signatures preserve declaration arity and reject synchronous exports', () => {
  assert.deepEqual(actionSignatures('export async function zero() {}\nexport async function one(value?: string) {}\nexport async function rest(...values: string[]) {}', 'actions.ts'), [
    { name: 'zero', arity: 0, rest: false }, { name: 'one', arity: 1, rest: false }, { name: 'rest', arity: 1, rest: true },
  ])
  assert.throws(() => actionSignatures('export function sync() {}', 'actions.ts'), /must be async/)
})

test('action references include the actual billing re-exports and exclude type-only aliases', async () => {
  const filename = join(repository, 'lib/billing/verification-client.ts')
  assert.deepEqual(actionReferences(await readFile(filename, 'utf8'), filename), [
    'billing.cardVerificationStatus', 'billing.getHostedUsage', 'billing.startCardVerification', 'billing.startPointsPurchase',
  ])
  assert.deepEqual(actionReferences(`
    import { getBilling as read, type getCreditBilling } from '@/app/actions/billing'
    export { startCardVerification as verify, type getHostedUsage } from '@/app/actions/billing'
    export type { cardVerificationStatus } from '@/app/actions/billing'
    export { startPointsPurchase } from '@/app/actions/billing'
  `, 'consumer.ts'), ['billing.getBilling', 'billing.startCardVerification', 'billing.startPointsPurchase'])
})

test('public configuration keeps only existing flags and discards the previous owner snapshot on reset', async () => {
  const store = await moduleFrom({ entry: 'client-configuration.ts' })
  let changes = 0
  const unsubscribe = store.subscribeClientConfiguration(() => { changes++ })
  const snapshot = { features: { flags: { 'mikka-cloud-computer': true, 'mikka-computer-tab-off': true, 'private-unlisted-flag': true }, cloudComputer: true }, daemonPackageName: '@aspectlylabs/mikka-dev' }
  store.setClientConfiguration(snapshot)
  assert.equal(store.getClientConfiguration().features.flags['mikka-cloud-computer'], true)
  assert.equal(store.getClientConfiguration().features.flags['mikka-computer-tab-off'], true)
  assert.equal(Object.hasOwn(store.getClientConfiguration().features.flags, 'private-unlisted-flag'), false)
  assert.equal(store.getClientConfiguration().daemonPackageName, '@aspectlylabs/mikka-dev')
  store.setClientConfiguration(snapshot)
  assert.equal(changes, 1)
  store.setClientConfiguration(null)
  assert.equal(store.getClientConfiguration().features.cloudComputer, false)
  assert.ok(Object.values(store.getClientConfiguration().features.flags).every(value => value === false))
  assert.equal(changes, 2)
  unsubscribe()
  store.setClientConfiguration(snapshot)
  assert.equal(changes, 2)
})

test('RPC sends only the versioned local envelope and preserves shared cache access-denial semantics', () => browser(async () => {
  const api = await moduleFrom({ source: `export { callAction } from ${JSON.stringify(join(renderer, 'rpc.ts'))}; export { getTransportState } from ${JSON.stringify(join(renderer, 'transport-state.ts'))}; export { readAccessFailure } from '@/lib/swr/persistent-cache';` })
  let request
  globalThis.fetch = async (path, init) => { request = { path, init }; return Response.json({ version: 1, ok: true, result: { saved: true } }) }
  assert.deepEqual(await api.callAction('module.action', [new Date('2026-01-01T00:00:00Z')]), { saved: true })
  assert.equal(request.path, '/mikka/api/desktop/rpc')
  assert.equal(request.init.credentials, 'omit')
  assert.equal(request.init.headers['x-mikka-desktop-protocol'], '1')
  assert.equal(request.init.headers['x-mikka-locale'], 'en')
  assert.equal(Object.hasOwn(request.init.headers, 'authorization'), false)
  assert.ok(request.init.body.includes('2026-01-01T00:00:00.000Z'))
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'workspaceAccessDenied' } }, { status: 403 })
  await assert.rejects(api.callAction('module.action', []), error => error.code === 'workspaceAccessDenied' && error.status === 403 && api.readAccessFailure(error) === 'workspace')
  assert.equal(api.getTransportState(), 'ready')
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'not_found' } }, { status: 404 })
  await assert.rejects(api.callAction('module.action', []), error => error.status === 404 && api.readAccessFailure(error) === 'resource')
  globalThis.fetch = async () => new Response('', { status: 401 })
  await assert.rejects(api.callAction('module.action', []), error => error.code === 'desktop_session_expired' && error.status === 401 && api.readAccessFailure(error) === 'session')
  assert.equal(api.getTransportState(), 'unauthenticated')
}))

test('a 401 main re-checked against a live session is a refused operation, not an expiry', () => browser(async () => {
  const api = await moduleFrom({ source: `export { callAction } from ${JSON.stringify(join(renderer, 'rpc.ts'))}; export { getTransportState } from ${JSON.stringify(join(renderer, 'transport-state.ts'))}; export { readAccessFailure } from '@/lib/swr/persistent-cache';` })
  let writes = 0
  globalThis.fetch = async () => Response.json({ version: 1, ok: true, result: null })
  await api.callAction('module.action', [])
  assert.equal(api.getTransportState(), 'ready')
  // Main confirmed the session (apps/desktop/src/main/bundled-auth.ts): the
  // write is refused with its own status and code, sent once, and nothing signs out.
  globalThis.fetch = async () => { writes++; return Response.json({ version: 1, ok: false, error: { code: 'desktop_session_expired' } }, { status: 401, headers: { 'x-mikka-session-active': '1' } }) }
  await assert.rejects(api.callAction('module.action', []), error => error.code === 'desktop_rpc_request_rejected' && error.status === 401
    && error.cause?.code === 'desktop_session_expired' && api.readAccessFailure(error) === null)
  assert.equal(writes, 1)
  assert.equal(api.getTransportState(), 'ready')
  // Without main's mark the same 401 is the session's verdict.
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'desktop_session_expired' } }, { status: 401 })
  await assert.rejects(api.callAction('module.action', []), error => error.code === 'desktop_session_expired' && error.status === 401 && api.readAccessFailure(error) === 'session')
  assert.equal(api.getTransportState(), 'unauthenticated')
}))

test('bootstrap only transports a workspace selector and uses server-proved cache authority', () => browser(async () => {
  const { readBootstrap } = await moduleFrom({ entry: 'bootstrap.ts' })
  const id = 'bf0f49e9-60ef-42a2-9e46-519b6010d7ef'
  const requests = []
  globalThis.fetch = async (_path, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({ version: 1, ok: true, result: { user: { id: 'owner' }, session: { id: 'session' }, cacheWorkspace: { workspaceId: id, role: 'member' }, onboarding: false } })
  }
  assert.deepEqual((await readBootstrap(id)).cacheWorkspace, { workspaceId: id, role: 'member' })
  assert.deepEqual(requests[0].args, [id])
  assert.equal((await readBootstrap('invalid-workspace')).cacheWorkspace, null)
  assert.deepEqual(requests[1].args, [])
  await readBootstrap()
  assert.deepEqual(requests[2].args, [])
}))

test('an explicit workspace restores the server selection before returning its freshly authorized cache', () => browser(async () => {
  const { readBootstrap } = await moduleFrom({ entry: 'bootstrap.ts' })
  const id = 'bf0f49e9-60ef-42a2-9e46-519b6010d7ef'
  const requests = []
  let selected = false, allowed = true
  globalThis.fetch = async (_path, init) => {
    const request = JSON.parse(init.body)
    requests.push([request.action, request.args])
    if (request.action === 'workspace.switchWorkspace') {
      selected = allowed
      return Response.json({ version: 1, ok: true, result: allowed ? { ok: true } : { ok: false, error: 'Membership suspended' } })
    }
    return Response.json({ version: 1, ok: true, result: {
      requestedWorkspaceSelected: selected, cacheWorkspace: allowed ? { workspaceId: id, role: selected ? 'member' : 'admin' } : null,
    } })
  }
  assert.deepEqual((await readBootstrap(id.toUpperCase())).cacheWorkspace, { workspaceId: id, role: 'member' })
  assert.deepEqual(requests, [['desktop.bootstrap', [id]], ['workspace.switchWorkspace', [id]], ['desktop.bootstrap', [id]]])
  requests.length = 0
  await readBootstrap(id)
  assert.deepEqual(requests, [['desktop.bootstrap', [id]]], 'ordinary same-scope navigation needs just one read')
  allowed = false
  assert.equal((await readBootstrap(id)).workspaceError, true, 'a revoked current scope cannot mount')
  selected = false
  const denied = await readBootstrap(id)
  assert.equal(denied.cacheWorkspace, null)
  assert.equal(denied.workspaceError, 'Membership suspended')
}))

test('a pinned expired Web installation can reopen its own sign-in control while an actual outage stays unavailable', () => browser(async () => {
  const { readBootstrap, readAuthentication } = await moduleFrom({ entry: 'bootstrap.ts' })
  let configuration = () => Response.json({ error: 'web_auth_session_expired' }, { status: 401 })
  globalThis.fetch = async path => String(path).endsWith('/api/desktop/config')
    ? configuration() : Response.json({ error: 'unauthorized' }, { status: 401 })
  const signedOut = { user: null, session: null, googleEnabled: false, githubEnabled: false, emailEnabled: false }
  assert.deepEqual(await readBootstrap(), { ...signedOut, cacheWorkspace: null, liveHomeWorkspaceId: null })
  assert.deepEqual(await readAuthentication(), signedOut)
  configuration = () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
  await assert.rejects(readBootstrap(), { code: 'desktop_backend_unreachable', status: 503 })
  configuration = () => Response.json({ error: 'unexpected' }, { status: 401 })
  await assert.rejects(readBootstrap(), { code: 'desktop_backend_unreachable', status: 401 })
}))

test('an old safe-session IPC completion cannot restore the previous account after an owner change', () => browser(async window => {
  const { authClient, setSession } = await moduleFrom({ entry: 'auth-client.ts' })
  const old = { user: { id: 'old-owner' }, session: { id: 'old-session' } }
  const current = { user: { id: 'current-owner' }, session: { id: 'current-session' } }
  let resolve
  window.mikka = { bundled: { session: () => new Promise(done => { resolve = done }) } }
  const request = authClient.getSession()
  setSession(current)
  resolve(old)
  assert.deepEqual(await request, { data: current, error: null })
  let reject
  window.mikka.bundled.session = () => new Promise((_resolve, fail) => { reject = fail })
  const failed = authClient.getSession()
  setSession(null)
  reject(new Error('late old account request'))
  assert.deepEqual(await failed, { data: null, error: null })
}))

test('native logout waits for queued shared-cache writes and clears them before returning', () => browser(async window => {
  const api = await moduleFrom({ source: `export { endSession } from ${JSON.stringify(join(renderer, 'auth-client.ts'))}; export { PersistentReadCache } from '@/lib/swr/persistent-cache';` })
  const events = []
  let release
  const writing = new Promise(done => { release = done })
  const storage = {
    activate: async () => [], remove: async () => {},
    write: async () => { events.push('writing'); await writing; events.push('written') },
    clear: async () => { events.push('cleared') },
  }
  const cache = new api.PersistentReadCache({ userId: 'owner', workspaceId: 'workspace', build: 'installed-build', role: 'member' }, storage)
  const disconnect = cache.connect(() => { events.push('retired') })
  window.mikka = { bundled: { signOut: async () => { events.push('signed-out') } } }
  try {
    cache.set('preferences', { _k: 'preferences', data: { theme: 'dark' } })
    await Promise.resolve()
    let settled = false
    const signingOut = api.endSession().then(result => { settled = true; return result })
    await new Promise(done => setImmediate(done))
    assert.equal(cache.isEnabled, false)
    assert.equal(settled, false)
    release()
    assert.equal((await signingOut).error, null)
    assert.deepEqual(events, ['writing', 'signed-out', 'retired', 'written', 'cleared'])
    cache.set('preferences', { data: { theme: 'late request' } })
    assert.equal(cache.size, 0)
  } finally { release(); disconnect(); await cache.flushed() }
}))

test('unsupported renderer state cannot be cleared by an older in-flight success', () => browser(async () => {
  const api = await moduleFrom({ source: `export { callAction } from ${JSON.stringify(join(renderer, 'rpc.ts'))}; export { getTransportState } from ${JSON.stringify(join(renderer, 'transport-state.ts'))};` })
  const cause = { code: 'api_version_below_floor', version: 1, minimum: 2 }
  globalThis.fetch = async () => Response.json({ error: 'update_required', minVersion: '2', minApiVersion: 2, message: 'Update Mikka before continuing.', cause }, { status: 426 })
  await assert.rejects(api.callAction('module.action', []), { code: 'desktop_client_update_required', cause })
  globalThis.fetch = async () => new Response('', { status: 426 })
  await assert.rejects(api.callAction('module.action', []), { code: 'desktop_client_update_required' })
  globalThis.fetch = async () => Response.json({ version: 1, ok: true, result: null })
  await api.callAction('module.action', [])
  assert.equal(api.getTransportState(), 'update-required')
}))

test('live transport uses a local handle, subscribes before connecting, and closes an aborted preparation', () => browser(async window => {
  const calls = []
  let listener
  const id = 'live-channel-id'
  window.mikka = { bundled: { live: {
    prepare: async workspace => { calls.push(['prepare', workspace]); return { id, expiresAt: 1000 } },
    onEvent: callback => { calls.push(['listen']); listener = callback; return () => { calls.push(['unlisten']) } },
    connect: async key => { calls.push(['connect', key]) }, send: async (key, data) => { calls.push(['send', key, data]) }, close: async key => { calls.push(['close', key]) },
  } } }
  const { browserRuntime } = await moduleFrom({ entry: 'live-runtime.ts' })
  const runtime = browserRuntime('workspace')
  const controller = new AbortController()
  const ticket = await runtime.ticket(controller.signal)
  assert.deepEqual(ticket, { url: `mikka-live://channel/${id}`, protocol: '', expiresAt: 1000 })
  const socket = runtime.socket(ticket)
  assert.deepEqual(calls.slice(1), [['listen'], ['connect', id]])
  const values = []
  socket.onmessage = event => { values.push(event.data) }
  listener({ id: 'other', type: 'message', data: 'ignored' })
  listener({ id, type: 'open' })
  listener({ id, type: 'message', data: 'revision' })
  socket.send('not-ping'); socket.send('ping')
  assert.deepEqual(values, ['revision'])
  assert.deepEqual(calls.at(-1), ['send', id, 'ping'])
  socket.close()
  assert.deepEqual(calls.slice(-2), [['unlisten'], ['close', id]])
  window.mikka.bundled.live.prepare = async () => { controller.abort(); return { id, expiresAt: 1000 } }
  assert.equal(await runtime.ticket(controller.signal), null)
  assert.deepEqual(calls.at(-1), ['close', id])
  assert.equal(await browserRuntime(null).ticket(new AbortController().signal), null)
}))

test('noVNC raw channel forwards exact binary slices and rejects malformed local handles', () => browser(async window => {
  const calls = []
  let listener
  const id = 'd2a80093-1865-48ef-a867-954948ef32e0'
  window.mikka = { bundled: { viewer: {
    onEvent: callback => { calls.push('listen'); listener = callback; return () => { calls.push('unlisten') } },
    connect: async key => { calls.push(['connect', key]) }, send: async (key, data) => { calls.push(['send', key, [...data]]) }, close: async key => { calls.push(['close', key]) },
  } } }
  const { viewerChannel } = await moduleFrom({ entry: 'viewer-socket.ts' })
  const channel = viewerChannel(`wss://desktop-viewer.invalid/${id}`)
  assert.deepEqual(calls, ['listen', ['connect', id]])
  let binary
  let closed = 0
  channel.onmessage = event => { binary = new Uint8Array(event.data) }
  channel.onclose = () => { closed++ }
  listener({ id, type: 'open' })
  listener({ id, type: 'message', data: new Uint8Array([8, 9, 10, 11]).subarray(1, 3) })
  assert.deepEqual([...binary], [9, 10])
  channel.send(new Uint8Array([82, 70, 66]))
  assert.deepEqual(calls.at(-1), ['send', id, [82, 70, 66]])
  channel.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, 1)
  assert.equal(channel.readyState, 3)
  assert.throws(() => viewerChannel(`wss://desktop-viewer.invalid/${id}?ticket=forbidden`), /invalid_desktop_viewer/)
  assert.throws(() => viewerChannel(`wss://user:password@desktop-viewer.invalid/${id}`), /invalid_desktop_viewer/)
}))

test('viewer HTTP seam retains shared response errors and routes ordinary requests through the unchanged web transport', () => browser(async window => {
  const calls = []
  window.mikka = { bundled: { viewer: { prepare: async input => { calls.push(input); return { status: 403, body: { error: 'computer_not_available' } } } } } }
  globalThis.fetch = async (path, init) => { calls.push({ path, method: init.method }); return Response.json({ machine: 'sleeping' }) }
  const { code } = await compileApplication("export { computerRequest } from '@/lib/computer/request'", 'desktop')
  const { computerRequest } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  await assert.rejects(computerRequest('/api/bots/bot-id/computer/viewer', { method: 'POST', json: { mode: 'view' } }), error => error.status === 403 && error.body.error === 'computer_not_available')
  assert.deepEqual(calls[0], { botId: 'bot-id', mode: 'view' })
  // Invalid percent escapes are untrusted route values: preserve the shared
  // typed 400 response without calling the privileged local viewer bridge.
  for (const malformed of ['%', '%FF', '%E0%A4%A']) {
    for (const endpoint of ['viewer', 'takeover']) {
      await assert.rejects(
        computerRequest(`/api/bots/${malformed}/computer/${endpoint}`, { method: 'POST', json: { mode: 'view' } }),
        error => error.status === 400 && error.body?.error === 'invalid_request' && error.cause instanceof URIError,
      )
    }
  }
  assert.equal(calls.length, 1, 'malformed bot IDs cannot reach the viewer IPC')
  assert.deepEqual(await computerRequest('/api/bots/bot-id/computer'), { machine: 'sleeping' })
  assert.equal(calls[1].path, '/mikka/api/bots/bot-id/computer')
}))

test('desktop tabs restore once at launch without overwriting later Settings navigation', { skip: needsOfficialUi }, () => browser(async window => {
  const saved = { items: [{ entries: ['/mikka/en/dashboard'], index: 0 }], active: 0 }
  window.localStorage.setItem('mikka:desktop:saved-tabs:v1', JSON.stringify(saved))
  window.document.documentElement.dataset.desktopWindow = 'main'
  globalThis.__mikkaDesktopTabsWindow = window
  const fixture = await moduleFrom({
    defines: { window: 'globalThis.__mikkaDesktopTabsWindow', document: 'globalThis.__mikkaDesktopTabsWindow.document' },
    source: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { DesktopTabs } from ${JSON.stringify(join(officialRenderer, 'desktop-tabs.tsx'))}
      export function setWindow(value) { globalThis.__mikkaDesktopTabsWindow = value }
      function EffectBarrier({ token, onEffect, onUnmount }) {
        React.useEffect(() => { onEffect(token) }, [token, onEffect])
        React.useEffect(() => () => { onUnmount() }, [onUnmount])
        return null
      }
      function waitWithTimeout(promise, label, timeoutMs = 5000) {
        let timer
        return Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(label)), timeoutMs)
          }),
        ]).finally(() => clearTimeout(timer))
      }
      export async function mount(container) {
        const root = createRoot(container)
        let token = 0
        let effectResolve = null
        let unmountResolve = null
        const unmounted = new Promise(resolve => { unmountResolve = resolve })
        const onEffect = seen => {
          if (seen === token && effectResolve) {
            const done = effectResolve
            effectResolve = null
            done()
          }
        }
        const onUnmount = () => {
          if (unmountResolve) {
            const done = unmountResolve
            unmountResolve = null
            done()
          }
        }
        const renderAndFlushEffects = async label => {
          const nextToken = ++token
          const flushed = new Promise(resolve => { effectResolve = resolve })
          root.render(React.createElement(
            React.Fragment,
            null,
            React.createElement(DesktopTabs),
            React.createElement(EffectBarrier, { token: nextToken, onEffect, onUnmount }),
          ))
          await waitWithTimeout(flushed, label)
        }
        try {
          await renderAndFlushEffects('DESKTOP_TABS_MOUNT_EFFECT_TIMEOUT')
          await renderAndFlushEffects('DESKTOP_TABS_RESTORE_EFFECT_TIMEOUT')
        } catch (error) {
          root.unmount()
          throw error
        }
        return { root, renderAndFlushEffects, unmounted }
      }
      export async function unmount(handle) {
        handle.root.unmount()
        await waitWithTimeout(handle.unmounted, 'DESKTOP_TABS_UNMOUNT_TIMEOUT')
      }
      export async function navigateForTest(handle, href) {
        globalThis.__mikkaDesktopTabsWindow.history.pushState(globalThis.__mikkaDesktopTabsWindow.history.state, '', href)
        globalThis.__mikkaDesktopTabsWindow.dispatchEvent(new globalThis.__mikkaDesktopTabsWindow.CustomEvent('mikka:desktop-history', { detail: { method: 'pushState', href } }))
        globalThis.__mikkaDesktopTabsWindow.dispatchEvent(new globalThis.__mikkaDesktopTabsWindow.Event('mikka:test-location'))
        await handle.renderAndFlushEffects('DESKTOP_TABS_NAVIGATE_EFFECT_TIMEOUT')
      }
    `,
    plugins: [{
      name: 'desktop-tabs-renderer-fixtures',
      setup(build) {
        build.onResolve({ filter: /^mikka:platform$/ }, () => ({ path: 'platform', namespace: 'desktop-tabs-fixture' }))
        build.onResolve({ filter: /^(?:next-intl|@\/lib\/intl\/i18n-client)$/ }, () => ({ path: 'next-intl', namespace: 'desktop-tabs-fixture' }))
        build.onResolve({ filter: /^@\/apps\/desktop\/src\/renderer\/location$/ }, args => args.importer.endsWith('/desktop-tabs.tsx') ? ({ path: 'location', namespace: 'desktop-tabs-fixture' }) : undefined)
        build.onLoad({ filter: /.*/, namespace: 'desktop-tabs-fixture' }, args => ({
          loader: 'js',
          resolveDir: repository,
          contents: args.path === 'platform'
            ? 'export const platform = "desktop"'
            : args.path === 'next-intl'
              ? 'export function useTranslations() { return (key, values) => key === "closeTab" ? `Close ${values?.title ?? ""}` : key }'
              : `import { useSyncExternalStore } from 'react'
                 const subscribe = callback => { globalThis.__mikkaDesktopTabsWindow.addEventListener('mikka:test-location', callback); return () => globalThis.__mikkaDesktopTabsWindow.removeEventListener('mikka:test-location', callback) }
                 const snapshot = () => globalThis.__mikkaDesktopTabsWindow.location.href
                 export function useLocation() { return new URL(useSyncExternalStore(subscribe, snapshot, snapshot)) }
                 export function navigate(href, replace = false) { globalThis.__mikkaDesktopTabsWindow.history[replace ? 'replaceState' : 'pushState'](globalThis.__mikkaDesktopTabsWindow.history.state, '', href); globalThis.__mikkaDesktopTabsWindow.dispatchEvent(new globalThis.__mikkaDesktopTabsWindow.Event('mikka:test-location')) }`,
        }))
      },
    }, officialUiResolution],
  })
  let mounted = null
  try {
    fixture.setWindow(window)
    const container = window.document.createElement('div')
    window.document.body.append(container)
    mounted = await fixture.mount(container)
    assert.equal(window.location.pathname, '/mikka/en/dashboard', 'startup restores the saved active route')
    await fixture.navigateForTest(mounted, '/mikka/en/settings')
    assert.equal(window.location.pathname, '/mikka/en/settings', 'later Settings navigation is not reset to the launch route')
  } finally {
    try {
      if (mounted) await fixture.unmount(mounted)
    } finally {
      delete globalThis.__mikkaDesktopTabsWindow
    }
  }
}))
