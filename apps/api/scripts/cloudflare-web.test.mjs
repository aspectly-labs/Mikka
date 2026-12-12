import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import gateway from '../../../cloudflare/web/gateway.mjs'
import { runRouteProbe } from '../../../scripts/ops/route-probe.mjs'

const request = (path, init) => new Request(new URL(path, 'https://app.example'), init)

test('the discrete GitHub ingress preserves the declared safe OPTIONS contract without webhook dispatch', async () => {
  const inventory = JSON.parse(await readFile(new URL('../generated/routes.json', import.meta.url), 'utf8'))
  const manifest = { ...inventory, routes: inventory.routes.filter(route => route.path === '/mikka/api/webhooks/github') }
  assert.equal(manifest.routes.length, 1)
  let calls = 0
  const env = { GITHUB_WEBHOOK: { fetch() { calls++; return new Response(null, { status: 405 }) } } }
  const report = await runRouteProbe({ baseUrl: 'https://app.example', manifest,
    fetchImpl: (url, init) => gateway.fetch(new Request(url, init), env) })
  assert.equal(report.status, 'pass')
  assert.equal(report.passed, 1)
  for (const path of ['/mikka/api/webhooks/github/', '/mikka/%61pi/webhooks/%67ithub?dpl=retired']) {
    const response = await gateway.fetch(request(path, { method: 'OPTIONS' }), env)
    assert.equal(response.status, 204)
    assert.equal(response.headers.get('allow'), 'OPTIONS, POST')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(await response.text(), '')
  }
  assert.equal(calls, 0)
  assert.equal((await gateway.fetch(request('/mikka/api/webhooks/github', { method: 'OPTIONS' }), { GITHUB_WEBHOOK: null })).status, 503)
})
