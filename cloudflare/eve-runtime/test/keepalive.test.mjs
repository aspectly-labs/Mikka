import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { beforeEach, mock, test } from 'node:test'

// The Worker entry imports the platform module; only its base class is used here.
registerHooks({ resolve(specifier, context, next) {
  return specifier === 'cloudflare:workers'
    ? { url: 'data:text/javascript,export class WorkerEntrypoint {}', shortCircuit: true }
    : next(specifier, context)
} })

const stateKey = 'mikka:eve-host:lifecycle:v1'
const base = {
  EVE_SOURCE_SHA: 'a'.repeat(40), EVE_UI_SHA: 'b'.repeat(40), EVE_RELEASE_ID: 'fixture-1',
  EVE_PUBLIC_ORIGIN: 'https://eve.example.test',
  EVE_ENV_MIKKA_DEPLOYMENT_STAGE: 'preview',
}
const postgres = { ...base, EVE_ENV_WORKFLOW_TARGET_WORLD: '@workflow/world-postgres', MIKKA_EVE_HOST_RESIDENCY: 'resident' }
const queue = { ...base, EVE_ENV_WORKFLOW_TARGET_WORLD: '@mikka/eve-cloudflare-world', MIKKA_EVE_HOST_RESIDENCY: 'on-demand' }

class NativeContainer {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.starts = 0 }
  renewActivityTimeout() {}
  async startAndWaitForPorts() { this.starts++; this.container = { running: true } }
}
mock.module('@cloudflare/containers', { namedExports: { Container: NativeContainer, ContainerProxy: class {} } })
const { EveRuntime } = await import('../src/index.mjs')
const { default: entry } = await import('../src/entry.mjs')

function host(bindings, state) {
  const map = new Map(state ? [[stateKey, state]] : [])
  const storage = {
    kv: { get: key => map.get(key), put: (key, value) => map.set(key, value) },
    async get(key) { return structuredClone(map.get(key)) },
    async put(key, value) { map.set(key, structuredClone(value)) },
  }
  return new EveRuntime({ storage, container: { async interceptOutboundHttps() {} }, exports: { EveProductOutbound: x => x } }, bindings)
}
beforeEach(() => mock.restoreAll())

test('a resident Postgres World host that is not running is started by the keepalive', async () => {
  const runtime = host(postgres)
  assert.equal(await runtime.ensureResident('fixture-1'), 'started')
  assert.equal(runtime.starts, 1)
  assert.equal(await runtime.ensureResident('fixture-1'), 'running')
  assert.equal(runtime.starts, 1)
})

test('the keepalive never wakes an on-demand host or a stopped release', async () => {
  const sleeping = host(queue)
  assert.equal(await sleeping.ensureResident('fixture-1'), 'on-demand')
  assert.equal(sleeping.starts, 0)
  const stopped = host(postgres, { releaseId: 'fixture-1', stopped: true })
  assert.equal(await stopped.ensureResident('fixture-1'), 'stopped')
  assert.equal(stopped.starts, 0)
  const replaced = host(postgres, { releaseId: 'fixture-0' })
  assert.equal(await replaced.ensureResident('fixture-1'), 'stopped')
  assert.equal(replaced.starts, 0)
  await assert.rejects(host(postgres).ensureResident('other-release'), /CF_EVE_RELEASE_MISMATCH/)
})

test('the cron handler keeps only the resident release alive', async () => {
  const calls = []
  const runtime = name => ({ getByName(id) { calls.push([name, id]); return { ensureResident: async release => { calls.push(['release', release]); return 'started' } } } })
  await entry.scheduled({}, { ...postgres, EVE_RUNTIME: runtime('postgres') })
  assert.deepEqual(calls, [['postgres', 'fixture-1'], ['release', 'fixture-1']])
  calls.length = 0
  await entry.scheduled({}, { ...queue, EVE_RUNTIME: runtime('queue') })
  assert.deepEqual(calls, [])
})

test('a failed keepalive reports only its stable code', async () => {
  const errors = []
  mock.method(console, 'error', value => { errors.push(value) })
  const EVE_RUNTIME = { getByName: () => ({ ensureResident: async () => { throw new Error('private-database-url') } }) }
  await assert.rejects(entry.scheduled({}, { ...postgres, EVE_RUNTIME }), error => error.message === 'CF_EVE_KEEPALIVE_UNAVAILABLE')
  assert.deepEqual(errors, ['CF_EVE_KEEPALIVE_UNAVAILABLE'])
})
