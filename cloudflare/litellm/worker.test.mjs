import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const modules = {
  'cloudflare:workers': 'export class WorkerEntrypoint {}',
  '@cloudflare/containers': `
    export class Container {
      constructor(ctx, env) { this.ctx = ctx; this.env = env }
      async destroy() {
        await new Promise(resolve => setImmediate(resolve))
        this.ctx.container.running = false
      }
      async startAndWaitForPorts(port, { abort, portReadyTimeoutMS = 20_000 }) {
        assertPort(port)
        const vm = this.ctx.container
        if (!vm.running) Object.assign(vm, { running: true, ready: false, env: this.envVars })
        abort.throwIfAborted()
        if (portReadyTimeoutMS < 27_000) throw Error('fixture port did not open before its deadline')
        vm.ready = true
      }
    }
    function assertPort(port) { if (port !== 4000) throw Error('unexpected port') }
    export function getContainer() {}
    export class ContainerProxy {}
  `,
}
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(modules, specifier)) return { url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true }
  return nextResolve(specifier, context)
}})
const { LiteLlm } = await import('./worker.mjs')
hooks.deregister()

const masterKey = 'synthetic-key-for-isolated-test-only'

function sharedContext() {
  const kv = new Map()
  kv.put = kv.set
  return {
    storage: { kv }, container: { running: false },
    blockConcurrencyWhile(init) {
      this.initialized = init()
      return this.initialized
    },
  }
}

async function reload(ctx, models, abort = new AbortController().signal) {
  const worker = new LiteLlm(ctx, { LITELLM_MASTER_KEY: masterKey, MIKKA_LITELLM_MODELS: models })
  await ctx.initialized
  // The SDK bypasses the start hook for healthy instances across Worker reloads.
  if (!ctx.container.running || !ctx.container.ready) await worker.startAndWaitForPorts(4000, { abort })
  return ctx.container.env
}

test('the shared LiteLLM instance stays warm only for the same model configuration', async () => {
  const ctx = sharedContext()
  const original = await reload(ctx, '["first"]')
  assert.equal(await reload(ctx, '["first"]'), original)
  assert.equal((await reload(ctx, '["second"]')).MIKKA_LITELLM_MODELS, '["second"]')
  assert.equal(ctx.storage.kv.size, 1)
  assert.match(ctx.storage.kv.values().next().value, /^[0-9a-f]{64}$/)
  assert.equal((await reload(ctx, '["first"]')).MIKKA_LITELLM_MODELS, '["first"]')
  const removed = await reload(ctx, undefined)
  assert.equal(removed.MIKKA_LITELLM_MODELS, undefined)
  assert.equal(await reload(ctx, undefined), removed)
})

test('an already-running LiteLLM instance without a recorded catalogue must restart', async () => {
  const ctx = sharedContext()
  ctx.container = { running: true, ready: true, env: { MIKKA_LITELLM_MODELS: '["old"]' } }
  assert.equal((await reload(ctx, undefined)).MIKKA_LITELLM_MODELS, undefined)
})

test('a failed replacement cannot be reused on rollback, even after the previous instance slept', async () => {
  for (const running of [true, false]) {
    const ctx = sharedContext()
    await reload(ctx, '["original"]')
    ctx.container.running = running
    await assert.rejects(reload(ctx, '["replacement"]', AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(ctx.storage.kv.size, 0)
    assert.equal((await reload(ctx, '["original"]')).MIKKA_LITELLM_MODELS, '["original"]')
  }
})

test('a cold LiteLLM port can open after the default deadline without losing request cancellation', async () => {
  const container = new LiteLlm(sharedContext(), { LITELLM_MASTER_KEY: masterKey })
  assert.equal(container.envVars.MIKKA_LITELLM_MODELS, undefined)
  const abort = new AbortController()
  await container.startAndWaitForPorts(4000, { abort: abort.signal })
  abort.abort()
  await assert.rejects(container.startAndWaitForPorts(4000, { abort: abort.signal }), { name: 'AbortError' })
})

test('LiteLLM intercepts the internal callback before the container starts', async () => {
  const calls = []
  const outbound = {}
  const ctx = sharedContext()
  ctx.exports = { SubscriptionChatOutbound: outbound }
  ctx.container.interceptOutboundHttps = (...args) => calls.push(args)
  const container = new LiteLlm(ctx, { LITELLM_MASTER_KEY: masterKey,
    MIKKA_LITELLM_MODELS: '[]', SUBSCRIPTION_API: {}, MIKKA_SUBSCRIPTION_CPA_CHAT_URL: 'https://outside.example.invalid' })
  assert.equal(container.envVars.MIKKA_LITELLM_MODELS, '[]')
  assert.equal(container.envVars.MIKKA_SUBSCRIPTION_CPA_CHAT_URL, 'https://subscription-chat.internal/mikka/api/internal/subscription/chat')
  assert.equal(container.envVars.MIKKA_LITELLM_PRIVATE_CA_FILE, '/etc/cloudflare/certs/cloudflare-containers-ca.crt')
  await container.startAndWaitForPorts(4000, { abort: new AbortController().signal })
  assert.deepEqual(calls, [['subscription-chat.internal', outbound]])
})
