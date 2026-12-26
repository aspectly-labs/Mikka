import assert from 'node:assert/strict'
import test from 'node:test'
import { browserModule } from '@mikka/frontend/scripts/test-module'
import { compileApplication, needsOfficialUi, officialUi } from '@mikka/frontend/scripts/application-test-build'
import { Window } from 'happy-dom'
import { join } from 'node:path'

async function loadRenderer(source) {
  const { code } = await compileApplication(source, 'desktop', [], officialUi)
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const dependency = name => JSON.stringify(join(officialUi.dir, 'apps/web/node_modules', name))

async function browser(callback) {
  const window = new Window({ url: 'mikka://app/mikka/en' })
  const saved = new Map()
  for (const key of ['window', 'document', 'self', 'location', 'localStorage', 'matchMedia', 'Element', 'HTMLElement', 'HTMLFieldSetElement', 'Node', 'Event', 'MessageEvent', 'CloseEvent']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value: key === 'window' ? window : key === 'matchMedia' ? window.matchMedia.bind(window) : window[key], configurable: true, writable: true })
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

test('a late successful switch cannot clear the mandatory upgrade screen', { skip: needsOfficialUi, timeout: 30000 }, () => browser(async window => {
  const ready = Promise.withResolvers()
  window.mikka = { bundled: { session: () => new Promise(() => {}), onSessionChanged: () => { ready.resolve() } } }
  const { mount, api, isUpgradeRequired } = await loadRenderer(`
    import { createElement } from ${dependency('react')}
    import { createRoot } from ${dependency('react-dom/client.js')}
    import { QueryClientProvider } from ${dependency('@tanstack/react-query/build/modern/index.js')}
    import { createRouter, createRootRoute, createMemoryHistory, RouterProvider } from ${dependency('@tanstack/react-router')}
    import { ApplicationShell } from ${dependency('@mikka/patterns/src/ApplicationShell.tsx')}
    import { createSessionClient } from ${dependency('../src/session.ts')}
    export { api, isUpgradeRequired } from ${dependency('@mikka/client/src/index.ts')}
    export async function mount() {
      const client = createSessionClient()
      const router = createRouter({ routeTree: createRootRoute({ component: ApplicationShell }), history: createMemoryHistory() })
      const app = createRoot(document.body)
      await router.load()
      app.render(createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })))
      return { client, unmount: () => { app.unmount(); client.clear() } }
    }
  `)
  const { client, unmount } = await mount()
  try {
    await ready.promise
    const pending = Promise.withResolvers(), started = Promise.withResolvers()
    globalThis.fetch = () => { started.resolve(); return pending.promise }
    const workspace = crypto.randomUUID()
    const older = client.getMutationCache().build(client, { mutationFn: () => api.switchWorkspace(workspace) }).execute()
    await started.promise
    const upgraded = Promise.withResolvers()
    const observer = new window.MutationObserver(() => {
      if (document.querySelector('[role="alert"]')) upgraded.resolve()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    for (const body of [JSON.stringify({ error: 'update_required', minApiVersion: 2 }), '']) {
      globalThis.fetch = async () => new Response(body, { status: 426 })
      await assert.rejects(client.fetchQuery({ queryKey: ['bots'], queryFn: () => api.bots(crypto.randomUUID()) }),
        error => error.status === 426 && isUpgradeRequired(error))
    }
    await upgraded.promise
    observer.disconnect()
    assert.match(document.body.textContent, /需要更新客户端/)
    const result = { ok: true, data: { workspaceId: workspace } }
    pending.resolve(Response.json({ version: 1, ok: true, result }))
    assert.deepEqual(await older, result)
    await window.happyDOM.waitUntilComplete()
    assert.match(document.body.textContent, /需要更新客户端/)
  } finally { unmount() }
}))

test('the shared workspace restores only its own tabs and later settings navigation wins', { skip: needsOfficialUi, timeout: 15000 }, () => browser(async window => {
  const scope = 'mikka:account:workspace'
  const thread = 'thread:' + crypto.randomUUID()
  window.localStorage.setItem(scope, JSON.stringify({ tabs: ['home', thread], active: thread }))
  window.localStorage.setItem('mikka:other:workspace', JSON.stringify({ tabs: ['settings'], active: 'settings' }))
  const { mount } = await loadRenderer(`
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
  `)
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
