import assert from 'node:assert/strict'
import test from 'node:test'
import { browserModule } from '@mikka/frontend/scripts/test-module'
import { compileApplication, needsOfficialUi, officialUi } from '@mikka/frontend/scripts/application-test-build'
import { Window } from 'happy-dom'
import { join } from 'node:path'

const native = { endpoint: '/api/desktop/rpc', credentials: 'omit', header: 'x-mikka-desktop-protocol' }
const sharedRuntime = () => browserModule(`
  export { callRemoteAction } from './lib/client-runtime/rpc'
  export { getTransportState } from './lib/client-runtime/transport-state'
  export { readAccessFailure } from './lib/swr/persistent-cache'
`)

async function browser(callback) {
  const window = new Window({ url: 'mikka://app/mikka/en' })
  const saved = new Map()
  for (const key of ['window', 'document', 'self', 'location', 'localStorage', 'Element', 'HTMLElement', 'Node', 'Event', 'MessageEvent', 'CloseEvent']) {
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
  const navigation = await browserModule("export * from './lib/client-runtime/location'")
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

test('concurrent browser RPCs remain separate cookie-bound requests', () => browser(async () => {
  const { callRemoteAction } = await sharedRuntime()
  const requests = []
  globalThis.fetch = async (path, { body, credentials, headers }) => {
    assert.equal(headers['x-mikka-rpc'], '1')
    assert.equal(Object.hasOwn(headers, 'authorization'), false)
    requests.push([path, JSON.parse(body).action, credentials])
    return Response.json({ version: 1, ok: true, result: [] })
  }
  const web = { endpoint: '/api/rpc', credentials: 'same-origin', header: 'x-mikka-rpc' }
  await Promise.all(['projects.listProjects', 'teams.listTeams'].map(action => callRemoteAction(action, [], web)))
  assert.deepEqual(requests, [
    ['/mikka/api/rpc', 'projects.listProjects', 'same-origin'],
    ['/mikka/api/rpc', 'teams.listTeams', 'same-origin'],
  ])
}))

test('RPC sends only the versioned local envelope and preserves shared cache access-denial semantics', () => browser(async () => {
  const api = await sharedRuntime()
  let request
  globalThis.fetch = async (path, init) => { request = { path, init }; return Response.json({ version: 1, ok: true, result: { saved: true } }) }
  assert.deepEqual(await api.callRemoteAction('module.action', [new Date('2026-01-01T00:00:00Z')], native), { saved: true })
  assert.equal(request.path, '/mikka/api/desktop/rpc')
  assert.equal(request.init.credentials, 'omit')
  assert.equal(request.init.headers['x-mikka-desktop-protocol'], '1')
  assert.equal(request.init.headers['x-mikka-locale'], 'en')
  assert.equal(Object.hasOwn(request.init.headers, 'authorization'), false)
  assert.ok(request.init.body.includes('2026-01-01T00:00:00.000Z'))
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'workspaceAccessDenied' } }, { status: 403 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), error => error.code === 'workspaceAccessDenied' && error.status === 403 && api.readAccessFailure(error) === 'workspace')
  assert.equal(api.getTransportState(), 'ready')
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'not_found' } }, { status: 404 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), error => error.status === 404 && api.readAccessFailure(error) === 'resource')
  globalThis.fetch = async () => new Response('', { status: 401 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), error => error.code === 'desktop_session_expired' && error.status === 401 && api.readAccessFailure(error) === 'session')
  assert.equal(api.getTransportState(), 'unauthenticated')
}))

test('a 401 main re-checked against a live session is a refused operation, not an expiry', () => browser(async () => {
  const api = await sharedRuntime()
  let writes = 0
  globalThis.fetch = async () => Response.json({ version: 1, ok: true, result: null })
  await api.callRemoteAction('module.action', [], native)
  assert.equal(api.getTransportState(), 'ready')
  // Main confirmed the session (apps/desktop/src/main/bundled-auth.ts): the
  // write is refused with its own status and code, sent once, and nothing signs out.
  globalThis.fetch = async () => { writes++; return Response.json({ version: 1, ok: false, error: { code: 'desktop_session_expired' } }, { status: 401, headers: { 'x-mikka-session-active': '1' } }) }
  await assert.rejects(api.callRemoteAction('module.action', [], native), error => error.code === 'desktop_rpc_request_rejected' && error.status === 401
    && error.cause?.code === 'desktop_session_expired' && api.readAccessFailure(error) === null)
  assert.equal(writes, 1)
  assert.equal(api.getTransportState(), 'ready')
  // Without main's mark the same 401 is the session's verdict.
  globalThis.fetch = async () => Response.json({ version: 1, ok: false, error: { code: 'desktop_session_expired' } }, { status: 401 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), error => error.code === 'desktop_session_expired' && error.status === 401 && api.readAccessFailure(error) === 'session')
  assert.equal(api.getTransportState(), 'unauthenticated')
}))

test('unsupported renderer state cannot be cleared by an older in-flight success', () => browser(async () => {
  const api = await sharedRuntime()
  const cause = { code: 'api_version_below_floor', version: 1, minimum: 2 }
  globalThis.fetch = async () => Response.json({ error: 'update_required', minVersion: '2', minApiVersion: 2, message: 'Update Mikka before continuing.', cause }, { status: 426 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), { code: 'desktop_client_update_required', cause })
  globalThis.fetch = async () => new Response('', { status: 426 })
  await assert.rejects(api.callRemoteAction('module.action', [], native), { code: 'desktop_client_update_required' })
  globalThis.fetch = async () => Response.json({ version: 1, ok: true, result: null })
  await api.callRemoteAction('module.action', [], native)
  assert.equal(api.getTransportState(), 'update-required')
}))

test('the shared workspace restores only its own tabs and later settings navigation wins', { skip: needsOfficialUi, timeout: 15000 }, () => browser(async window => {
  const scope = 'mikka:account:workspace'
  const thread = 'thread:' + crypto.randomUUID()
  window.localStorage.setItem(scope, JSON.stringify({ tabs: ['home', thread], active: thread }))
  window.localStorage.setItem('mikka:other:workspace', JSON.stringify({ tabs: ['settings'], active: 'settings' }))
  const dependency = name => JSON.stringify(join(officialUi.dir, 'apps/web/node_modules', name))
  const { code } = await compileApplication(`
    import { createElement, useLayoutEffect } from ${dependency('react')}
    import { createRoot } from ${dependency('react-dom/client.js')}
    import { createRouter, createRootRoute, createRoute, createMemoryHistory, RouterProvider } from ${dependency('@tanstack/react-router')}
    import { useWorkspaceTabs } from ${JSON.stringify(join(officialUi.dir, 'packages/patterns/src/useWorkspaceController.ts'))}
    export async function mount(scope, report) {
      function Tabs() {
        const { active, tabs } = useWorkspaceTabs(scope)
        useLayoutEffect(() => report({ active, tabs }), [active, tabs])
        return null
      }
      const root = createRootRoute({ component: Tabs })
      const routeTree = root.addChildren(['/', '/settings'].map(path => createRoute({ getParentRoute: () => root, path })))
      const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/mikka/'] }), basepath: '/mikka' })
      const app = createRoot(document.createElement('div'))
      await router.load()
      app.render(createElement(RouterProvider, { router }))
      return { router, unmount: () => app.unmount() }
    }
  `, 'desktop', [], officialUi)
  const { mount } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const restored = Promise.withResolvers()
  const settings = Promise.withResolvers()
  const { router, unmount } = await mount(scope, state => {
    if (state.active === 'settings') settings.resolve(state)
    else restored.resolve(state)
  })
  try {
    assert.deepEqual(await restored.promise, { active: thread, tabs: ['home', thread] })
    await router.navigate({ to: '/settings' })
    assert.deepEqual(await settings.promise, { active: 'settings', tabs: ['home', thread, 'settings'] })
    assert.equal(router.history.location.pathname, '/mikka/settings')
  } finally { unmount() }
}))
