import { registerHooks } from 'node:module'

const modules = {
  'cloudflare:workers': 'export class WorkerEntrypoint { constructor(ctx, env) { this.env = env } }',
  '@cloudflare/containers': `
    export class Container {
      constructor(ctx, env) { this.ctx = ctx; this.env = env }
      fetch(request) { return this.ctx.fetch(request) }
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
    export function getContainer(binding) { return binding }
    export class ContainerProxy {}
  `,
}
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(modules, specifier)) return { url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true }
  return nextResolve(specifier, context)
}})
const { LiteLlm, default: LiteLlmService } = await import('./worker.mjs')
hooks.deregister()
export { LiteLlm }

export const masterKey = 'synthetic-key-for-isolated-test-only'

export function sharedContext() {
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

export async function converter(ctx, models, credentials = { LITELLM_MASTER_KEY: masterKey, AI_GATEWAY_API_KEY: 'synthetic' }) {
  const raw = typeof models === 'string' ? models : JSON.stringify(models)
  const worker = new LiteLlm(ctx, { ...credentials, MIKKA_LITELLM_MODELS: raw })
  await ctx.initialized
  if (!ctx.container.running) await worker.startAndWaitForPorts(4000, { abort: new AbortController().signal })
  return new LiteLlmService(ctx, { LITELLM_CONTAINER: worker })
}
