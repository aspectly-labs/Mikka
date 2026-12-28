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
  const output = await build({
    absWorkingDir: root, entryPoints: ['apps/desktop/src/main/bundled-bridge.ts'],
    write: false, bundle: true, platform: 'node', format: 'cjs',
    tsconfig: join(root, 'apps/desktop/tsconfig.json'),
    plugins: [{ name: 'electron-ipc-boundary', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'ipc', namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const ipcMain = globalThis.fixtureIPC', loader: 'js' }))
    } }],
  })
  const module = { exports: {} }
  runInNewContext(output.outputFiles[0].text, { module, exports: module.exports, URL,
    fixtureIPC: { handle: (name, fn) => handlers.set(name, fn), on: () => {} },
  })
  let restore, reads = 0
  const restoring = new Promise(resolve => { restore = resolve })
  const calls = []
  const auth = { whenRestored: () => restoring, signOut: () => calls.push('sign-out'), session: () => { reads++; return { user: { id: 'retained' }, session: { id: 'public-session' } } } }
  const live = { closeOwner: id => calls.push(id), closeAll: () => calls.push('all') }
  const servers = { select: () => calls.push('select'), disconnect: () => calls.push('disconnect') }
  module.exports.registerBundledBridge(auth, live, servers, {})
  const sessionHandler = handlers.get('bundled:session')
  const frame = { url: 'mikka://app/mikka', parent: null }
  let destroyed = false
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => destroyed })
  const event = { senderFrame: frame, sender }
  return { handlers, calls, sessionHandler, event, restore, state: () => ({ reads }), destroy: () => { destroyed = true } }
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

test('live channels follow the owning document and close before account or server changes', async () => {
  const { handlers, calls, sessionHandler, event, restore } = await fixture()
  restore()
  await sessionHandler(event)
  await sessionHandler(event)
  for (const [isMainFrame, isSameDocument] of [[false, false], [true, true], [true, false]])
    event.sender.emit('did-start-navigation', { isMainFrame, isSameDocument })
  assert.deepEqual(calls, [1])
  for (const action of ['server-select', 'server-disconnect', 'sign-out'])
    await handlers.get('bundled:' + action)(event)
  event.sender.emit('destroyed')
  assert.deepEqual(calls, [1, 'all', 'select', 'all', 'disconnect', 'all', 'sign-out', 1])
})
