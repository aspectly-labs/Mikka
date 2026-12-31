import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../..', import.meta.url))
async function fixture() {
  const handlers = new Map()
  const urls = []
  const output = await build({
    absWorkingDir: root, entryPoints: ['apps/desktop/src/main/bundled-bridge.ts'],
    write: false, bundle: true, platform: 'node', format: 'cjs',
    tsconfig: join(root, 'apps/desktop/tsconfig.json'),
    plugins: [{ name: 'electron-ipc-boundary', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'ipc', namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const ipcMain = globalThis.fixtureIPC, shell = globalThis.shell', loader: 'js' }))
    } }],
  })
  const module = { exports: {} }
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, URL,
    fixtureIPC: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    shell: { openExternal: url => urls.push(url) },
  })
  let restore, reads = 0
  const restoring = new Promise(resolve => { restore = resolve })
  const calls = []
  const auth = {
    serverUrl: () => 'https://team.example/mikka', canConnect: () => true,
    restore: () => restoring, signOut: () => calls.push('sign-out'),
    session: () => { reads++; return { user: { id: 'retained' }, session: { id: 'public-session' } } },
  }
  const live = { closeOwner: id => calls.push(id), closeAll: () => calls.push('all') }
  const servers = { select: () => calls.push('select'), disconnect: () => calls.push('disconnect') }
  module.exports.registerBundledBridge(auth, live, servers, {})
  const sessionHandler = handlers.get('bundled:session')
  const frame = { url: 'mikka://app/mikka', parent: null }
  let destroyed = false
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: frame, isLoadingMainFrame: () => false, isDestroyed: () => destroyed })
  const event = { senderFrame: frame, sender }
  return { handlers, calls, auth, urls, sessionHandler, event, restore, state: () => ({ reads }), destroy: () => { destroyed = true } }
}

test('bundled IPC does not return a false signed-out projection while the vault is restoring', async () => {
  const { sessionHandler, event, restore, state } = await fixture()
  let finished = false
  const result = sessionHandler(event).then(value => { finished = true; return value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  assert.equal(state().reads, 0)
  restore()
  assert.equal((await result).user.id, 'retained')
  assert.equal(state().reads, 1)
})

test('a destroyed or newly untrusted sender cannot run queued IPC after restoration', async t => {
  for (const reason of ['destroyed', 'navigation']) await t.test(reason, async () => {
    const { sessionHandler, event, restore, state, destroy } = await fixture()
    const result = sessionHandler(event)
    if (reason === 'destroyed') destroy()
    else event.senderFrame = { url: 'https://foreign.invalid/', parent: null }
    const rejected = assert.rejects(result, error => error.message === 'desktop_request_failed')
    restore()
    await rejected
    assert.equal(state().reads, 0)
  })
})

test('live channels follow the owning document and close only for active server or account changes', async () => {
  const { handlers, calls, sessionHandler, event, restore } = await fixture()
  restore()
  await sessionHandler(event)
  await sessionHandler(event)
  for (const [isMainFrame, isSameDocument] of [[false, false], [true, true], [true, false]])
    event.sender.emit('did-start-navigation', { isMainFrame, isSameDocument })
  assert.deepEqual(calls, [1])
  await handlers.get('bundled:server-select')(event, 'https://other.example/mikka')
  // Disconnecting an inactive server must not close active live channels.
  await handlers.get('bundled:server-disconnect')(event, 'https://other.example/mikka')
  // Disconnecting the active server (even with trailing slash / uppercase host) closes active live channels first.
  await handlers.get('bundled:server-disconnect')(event, 'https://TEAM.EXAMPLE/mikka/')
  await handlers.get('bundled:sign-out')(event)
  event.sender.emit('destroyed')
  assert.deepEqual(calls, [1, 'all', 'select', 'disconnect', 'all', 'disconnect', 'all', 'sign-out', 1])
})

test('a trusted click opens a PR or mail outside the app, without a page-callable link opener', async () => {
  const { handlers, event, urls, restore, auth } = await fixture()
  const output = await build({
    absWorkingDir: root, entryPoints: ['apps/desktop/src/preload/index.ts'], external: ['electron'],
    write: false, bundle: true, platform: 'node', format: 'cjs',
  })
  const listeners = new Map()
  const window = { location: new URL(event.senderFrame.url), addEventListener: (type, fn) => listeners.set(type, fn) }
  window.top = window
  class HTMLAnchorElement extends URL { hasAttribute() { return false } }
  const electron = {
    contextBridge: { exposeInMainWorld: (name, surface) => { window[name] = surface } },
    ipcRenderer: {
      sendSync: channel => { handlers.get(channel)(event); return event.returnValue },
      send: (channel, ...args) => handlers.get(channel)(event, ...args),
      invoke: channel => handlers.get(channel)(event),
      on: (channel, fn) => listeners.set(channel, fn),
    },
  }
  runInNewContext(output.outputFiles[0].text, {
    window, document: { documentElement: { dataset: {} } }, HTMLAnchorElement,
    process: { argv: ['--mikka-app-origin=mikka://app', '--mikka-window-kind=main'] },
    __MIKKA_APP_VERSION__: 'test', __MIKKA_FLAVOR__: 'dev', require: () => electron,
  })
  restore()
  await window.mikka.bundled.session()
  const pr = 'https://github.com/org/repo/pull/42'
  const mail = 'mailto:review@example.test'
  function click(url, options = {}) {
    const link = new HTMLAnchorElement(url)
    const click = { type: 'click', isTrusted: true, button: 0, composedPath: () => [{}, link],
      preventDefault() { this.defaultPrevented = true }, ...options }
    listeners.get(click.type)(click)
    return !!click.defaultPrevented
  }
  assert.equal(click(pr, { isTrusted: false }), false)
  assert.equal(click(pr, { type: 'auxclick', button: 2 }), false)
  assert.equal(click('mikka://app/mikka/settings'), false)
  assert.equal(click(pr), true)
  assert.equal(click(mail, { type: 'auxclick', button: 1 }), true)
  for (const url of ['https://app.aspectlylabs.com/mikka', 'https://app.aspectlylabs.com./mikka',
    'https://team.example/other', 'https://person:secret@github.com', 'javascript:alert(1)', 'file:///tmp/file']) click(url)
  listeners.get('bundled:session-changed')()
  click(pr)
  await window.mikka.bundled.session()
  auth.session = () => ({ user: { id: 'retained' }, session: { id: 'another-session' } })
  click(pr)
  auth.session = () => ({ user: { id: 'different' }, session: { id: 'public-session' } })
  click(pr)
  auth.session = () => null
  click(pr)
  await window.mikka.bundled.session()
  click(pr)
  click('https://team.example/mikka/forgot-password?next=elsewhere')
  click('https://team.example/mikka/forgot-password')
  assert.deepEqual(urls, [pr, mail, 'https://team.example/mikka/forgot-password'])

  // Remote HTTP(S) documents never receive window.mikka even if passed as --mikka-app-origin.
  const remoteWindow = { location: new URL('https://app.aspectlylabs.com/mikka'), addEventListener() {} }
  remoteWindow.top = remoteWindow
  const remoteElectron = {
    contextBridge: { exposeInMainWorld: (name, surface) => { remoteWindow[name] = surface } },
    ipcRenderer: electron.ipcRenderer,
  }
  runInNewContext(output.outputFiles[0].text, {
    window: remoteWindow, document: { documentElement: { dataset: {} } }, HTMLAnchorElement,
    process: { argv: ['--mikka-app-origin=https://app.aspectlylabs.com', '--mikka-window-kind=main'] },
    __MIKKA_APP_VERSION__: 'test', __MIKKA_FLAVOR__: 'dev', require: () => remoteElectron,
  })
  assert.equal(remoteWindow.mikka, undefined)
})

test('the active server and the current trusted top-level document must still own a link activation', async () => {
  const { handlers, auth, event, urls, destroy } = await fixture()
  const activate = (server = auth.serverUrl()) => handlers.get('bundled:activate-link')(
    event, 'https://github.com/org/repo/pull/42', server, 'retained', 'public-session')
  activate('https://old.example/mikka')
  auth.canConnect = () => false
  activate()
  auth.canConnect = () => true
  const frame = event.senderFrame
  event.senderFrame = { ...frame }
  activate()
  event.senderFrame = frame
  frame.parent = {}
  activate()
  frame.parent = null
  frame.url = 'mikka://app/mikka/api/artifacts/example'
  activate()
  frame.url = 'mikka://app/mikka'
  frame.detached = true
  activate()
  frame.detached = false
  event.sender.isLoadingMainFrame = () => true
  activate()
  event.sender.isLoadingMainFrame = () => false
  destroy()
  activate()
  assert.deepEqual(urls, [])
})
