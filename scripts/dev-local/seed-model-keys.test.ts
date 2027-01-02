import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { closeSetupResources, modelOrderSeedAction } from './seed-model-keys'

const execFileAsync = promisify(execFile)
const root = resolve(import.meta.dirname, '../..')

test('model-order seeding uses production writer changes for position zero', () => {
  const first = { harness: 'claude_code' as const, model: 'opaque-one', source: { kind: 'api_key' as const, keyId: 'key-1' } }
  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'default-1', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'add', entries: [first], at: 0 })

  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'codex', entries: [
    { id: 'codex-default', harness: 'codex', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'add', entries: [{ ...first, harness: 'codex' }], at: 0 })

  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'codex-default', harness: 'codex', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'first-existing', harness: 'claude_code', model: 'opaque-one', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'reorder', ids: ['first-existing', 'codex-default', 'claude-default'] })

  assert.equal(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'first-existing', harness: 'claude_code', model: 'opaque-one', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), null)
  assert.equal(modelOrderSeedAction({ customized: true, preferredHarness: 'claude_code', entries: [] }, 'key-1', 'opaque-one'), null)
})

test('closeSetupResources closes the global undici dispatcher cleanly even if a pool closer rejects', async t => {
  let socketClosed!: () => void
  const socketClosedPromise = new Promise<void>(done => { socketClosed = done })
  const server = createServer((_req, res) => res.end('ok'))
  server.keepAliveTimeout = 60_000
  server.on('connection', socket => { socket.once('close', socketClosed) })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>(done => {
    server.closeAllConnections()
    server.close(() => done())
  }))

  const previous = getGlobalDispatcher()
  const agent = new Agent({ keepAliveTimeout: 60_000 })
  const closeSpy = t.mock.method(agent, 'close')
  setGlobalDispatcher(agent)
  t.after(async () => {
    setGlobalDispatcher(previous)
    if (!agent.closed) await agent.close()
  })

  const { port } = server.address() as AddressInfo
  const response = await fetch(`http://127.0.0.1:${port}/v1/models`)
  assert.equal(await response.text(), 'ok')

  let secondClosed = false
  await closeSetupResources([
    () => Promise.reject(new Error('pool end failed')),
    async () => { secondClosed = true },
  ])

  await socketClosedPromise
  assert.equal(secondClosed, true)
  assert.ok(closeSpy.mock.callCount() >= 1)
  assert.equal(agent.closed, true)
})

test('seed-model-keys CLI exits non-zero when setup rejects', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [
      '--import', './tests/support/server-only.mjs', '--import', 'tsx',
      'scripts/dev-local/seed-model-keys.ts', 'owner-1', '00000000-0000-4000-8000-000000000001',
    ], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'production', NODE_USE_ENV_PROXY: '1' },
      timeout: 15_000,
    }),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number' && error.code !== 0,
  )
})
