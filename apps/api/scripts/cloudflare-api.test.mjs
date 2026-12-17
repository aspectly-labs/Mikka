import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { internalOnlyPath, internalOnlyRoutes } from '@mikka/protocol/internal-api-routes'
import { runRouteProbe } from '../../../scripts/ops/route-probe.mjs'

async function ingressModule() {
  const { registerHooks } = await import('node:module')
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const modules = {
        'cloudflare:workers': 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }',
        '@cloudflare/containers': 'export class Container { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class ContainerProxy {}',
      }
      if (modules[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  try { return await import('../../../cloudflare/api/ingress/worker.mjs') }
  finally { hooks.deregister() }
}

test('the staging route probe passes against the real ingress worker only when internal routes are closed', async () => {
  const { default: ApiIngress } = await ingressModule()
  const origin = 'https://app.example'
  let getByNameCalls = 0
  const ingress = new ApiIngress({}, {
    PUBLIC_ORIGIN: origin,
    BUSINESS_API: {
      getByName() {
        getByNameCalls++
        return { fetch() { return Response.json({ forwarded: true }) } }
      },
    },
  })

  for (const path of ['/mikka/api/internal/subscription/chat', '/mikka/api/internal/%73ubscription/chat', '/mikka/api/internal/subscription/chat/']) {
    assert.equal((await ingress.fetch(new Request(origin + path, { method: 'POST', body: '{}' }))).status, 404)
  }
  assert.equal(getByNameCalls, 0)
  // The staging route probe uses the edge's own predicate: every internal-only route in the generated inventory
  // is closed at this worker, and the probe passes only on that 404 (scripts/ops/route-probe.mjs).
  const inventory = JSON.parse(await readFile(new URL('../generated/routes.json', import.meta.url), 'utf8'))
  const internal = { ...inventory, routes: inventory.routes.filter(route => internalOnlyPath(route.path)) }
  assert.deepEqual(internal.routes.map(route => route.path), internalOnlyRoutes)
  const probe = await runRouteProbe({ baseUrl: origin, manifest: internal, fetchImpl: (url, init) => ingress.fetch(new Request(url, init)) })
  assert.deepEqual([probe.status, probe.results.map(result => [result.route, result.status])], ['pass', internalOnlyRoutes.map(path => [path, 404])])
  assert.equal(getByNameCalls, 0)
})
