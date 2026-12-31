import assert from 'node:assert/strict'
import test from 'node:test'
import { compileApplication, needsOfficialUi, officialUi } from '@mikka/frontend/scripts/application-test-build'
import { Window } from 'happy-dom'
import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

async function loadRenderer(source) {
  const { code } = await compileApplication(source, 'desktop', [], officialUi)
  // Keep stack frames small even when React reports a full renderer error.
  const root = await mkdtemp(join(tmpdir(), 'mikka-renderer-'))
  try {
    const entry = join(root, 'app.mjs')
    await writeFile(entry, code)
    return await import(pathToFileURL(entry).href)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const dependency = name => JSON.stringify(join(officialUi.dir, 'apps/web/node_modules', name))

async function browser(callback) {
  const window = new Window({ url: 'mikka://app/mikka/en' })
  window.localStorage.setItem('mikka:language', 'en')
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

test('a late successful switch cannot clear the mandatory upgrade screen', { skip: needsOfficialUi, timeout: 30000 }, () => browser(async window => {
  function assertUpgradeScreen() {
    assert.equal(document.documentElement.lang, 'en')
    assert.equal(document.querySelector('h1')?.textContent, 'Update required')
    assert.equal(document.querySelector('[role="alert"] button')?.textContent, 'Refresh page')
  }
  const ready = Promise.withResolvers()
  window.mikka = {
    app: { runtime: 'electron', serverUrl: 'https://desktop.example.test' },
    ssh: { autoLocal: () => assert.fail('device setup requires an authenticated account') },
    bundled: { session: () => { ready.resolve(); return new Promise(() => {}) } },
  }
  const { mount, api, isUpgradeRequired } = await loadRenderer(`
    import { createElement } from ${dependency('react')}
    import { createRoot } from ${dependency('react-dom/client.js')}
    import { QueryClientProvider } from ${dependency('@tanstack/react-query/build/modern/index.js')}
    import { createRouter, createRootRoute, createMemoryHistory, RouterProvider } from ${dependency('@tanstack/react-router')}
    import { ApplicationShell } from ${dependency('@mikka/patterns/src/ApplicationShell.tsx')}
    import { LanguageProvider } from ${dependency('@mikka/patterns/src/Language.tsx')}
    import { createSessionClient } from ${dependency('../src/session.ts')}
    export { api, isUpgradeRequired } from ${dependency('@mikka/client/src/index.ts')}
    export async function mount() {
      const client = createSessionClient()
      client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, gcTime: Infinity }, mutations: { gcTime: Infinity } })
      const router = createRouter({ routeTree: createRootRoute({ component: ApplicationShell }), history: createMemoryHistory() })
      const app = createRoot(document.body)
      await router.load()
      app.render(createElement(QueryClientProvider, { client },
        createElement(LanguageProvider, null, createElement(RouterProvider, { router }))))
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
    assertUpgradeScreen()
    const result = { ok: true, data: { workspaceId: workspace } }
    pending.resolve(Response.json({ version: 1, ok: true, result }))
    assert.deepEqual(await older, result)
    await window.happyDOM.waitUntilComplete()
    assertUpgradeScreen()
  } finally { unmount() }
}))

test('the shared workspace restores only its own tabs and later settings navigation wins', { skip: needsOfficialUi, timeout: 15000 }, () => browser(async window => {
  const scope = 'mikka:account:workspace'
  const thread = 'thread:' + crypto.randomUUID()
  window.localStorage.setItem(scope, JSON.stringify({ tabs: ['home', thread], active: thread }))
  window.localStorage.setItem('mikka:other:workspace', JSON.stringify({ tabs: ['settings'], active: 'settings' }))
  const { mount } = await loadRenderer(`
    import { createElement, useLayoutEffect } from ${dependency('react')}
    import { QueryClient, QueryClientProvider } from ${dependency('@tanstack/react-query/build/modern/index.js')}
    import { createRoot } from ${dependency('react-dom/client.js')}
    import { createRouter, createRootRoute, createRoute, createMemoryHistory, RouterProvider } from ${dependency('@tanstack/react-router')}
    import { LanguageProvider } from ${dependency('@mikka/patterns/src/Language.tsx')}
    import { useWorkspaceTabs } from ${JSON.stringify(join(officialUi.dir, 'packages/patterns/src/useWorkspaceController.ts'))}
    export async function mount(scope, report) {
      function Tabs() {
        const { active, tabs } = useWorkspaceTabs(scope, 'own', {})
        useLayoutEffect(() => report({ active, tabs }), [active, tabs])
        return null
      }
      const root = createRootRoute({ component: Tabs })
      const routeTree = root.addChildren(['/', '/settings'].map(path => createRoute({ getParentRoute: () => root, path })))
      const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/mikka/'] }), basepath: '/mikka' })
      const app = createRoot(document.createElement('div'))
      await router.load()
      const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
      app.render(createElement(QueryClientProvider, { client },
        createElement(LanguageProvider, null, createElement(RouterProvider, { router }))))
      return { router, unmount: () => { app.unmount(); client.clear() } }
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
    const entry = { mikkaEntry: { index: 3, task: { start: 1, doc: 'document', list: true } }, untouched: 'retained' }
    await router.navigate({ to: '/settings', search: { section: 'models', workspace: 'own' }, hash: 'preferred', state: entry })
    assert.deepEqual(await settings.promise, { active: 'settings', tabs: ['home', thread, 'settings'] })
    assert.equal(router.history.location.href, '/mikka/settings?section=models&workspace=own#preferred')
    assert.deepEqual(router.history.location.state.mikkaEntry, entry.mikkaEntry)
    assert.equal(router.history.location.state.untouched, entry.untouched)
  } finally { unmount() }
}))
