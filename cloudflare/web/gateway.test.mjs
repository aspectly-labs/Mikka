import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import gateway from './gateway.mjs'
import release from './release.mjs'

const request = (path, init) => new Request(new URL(path, 'https://app.example'), init)
const services = () => ({
  API: { fetch: r => Response.json({ service: 'api', path: new URL(r.url).pathname }) },
  CLOUD: { fetch: r => Response.json({ service: 'cloud', path: new URL(r.url).pathname }) },
  ASSETS: { fetch: r => new Response(new URL(r.url).pathname === '/index.html' ? '<html lang="zh-CN">app</html>' : 'asset') },
})

test('gateway honors retained asset/API pins, uses current for version and navigation, rejects missing and conflicting pins', async () => {
  const env = { CURRENT_RELEASE: 'new', RELEASES: { old: 'OLD', new: 'NEW' } }
  for (const binding of ['NEW', 'OLD']) env[binding] = { fetch: r => {
    assert.equal(r.headers.has('cloudflare-workers-version-overrides'), false)
    return new Response(binding)
  } }
  const go = (path, headers = {}) => gateway.fetch(request(path, { headers: { 'cloudflare-workers-version-overrides': 'untrusted', ...headers } }), env)
  assert.equal(await (await go('/mikka/api/rpc', { 'x-deployment-id': 'old' })).text(), 'OLD')
  assert.equal(await (await go('/mikka/assets/old.js?dpl=old')).text(), 'OLD')
  assert.equal(await (await go('/mikka/api/version?dpl=old', { 'x-deployment-id': 'old' })).text(), 'NEW')
  assert.equal(await (await go('/mikka/sign-in?dpl=old')).text(), 'NEW')
  assert.equal((await go('/mikka/api/rpc', { 'x-deployment-id': 'retired' })).status, 409)
  assert.equal((await go('/mikka/assets/chunk.js?dpl=new&dpl=old')).status, 400)
  assert.equal((await go('/mikka/api/rpc?dpl=new', { 'x-deployment-id': 'old' })).status, 400)
  assert.equal((await go('/mikka/assets/chunk.js?dpl=constructor')).status, 409)
  delete env.NEW
  assert.equal((await go('/mikka/api/version')).status, 503)
})

test('GitHub callback keeps one ingress across pins and forwards the signed bytes and backend response', async () => {
  const calls = []
  const original = new TextEncoder().encode('{\r\n  "test": "验收"\r\n}\n')
  const env = { CURRENT_RELEASE: 'new', RELEASES: { old: 'OLD', new: 'NEW' },
    OLD: { fetch: () => new Response('old') }, NEW: { fetch: () => new Response('new') },
    GITHUB_WEBHOOK: { async fetch(input) {
      const url = new URL(input.url)
      assert.ok(['/mikka/api/webhooks/github', '/mikka/api/webhooks/github/'].includes(url.pathname))
      assert.equal(input.headers.get('cloudflare-workers-version-overrides'), null)
      assert.equal(input.headers.get('x-hub-signature-256'), 'test-signature')
      assert.deepEqual(new Uint8Array(await input.arrayBuffer()), original)
      calls.push(input.headers.get('x-github-event'))
      return new Response('upstream', { status: 401 })
    } },
  }
  for (const [path, event] of [['/mikka/api/webhooks/github?dpl=retired', 'workflow_run'],
    ['/mikka/api/webhooks/github/?dpl=new&dpl=old', 'pull_request'], ['/mikka/%61pi/webhooks/%67ithub?dpl=old', 'check_suite']]) {
    const result = await gateway.fetch(request(path, { method: 'POST', body: original, headers: {
      'x-github-event': event, 'x-hub-signature-256': 'test-signature', 'x-deployment-id': 'old',
      'cloudflare-workers-version-overrides': 'untrusted' } }), env)
    assert.equal(result.status, 401)
    assert.equal(await result.text(), 'upstream')
  }
  assert.deepEqual(calls, ['workflow_run', 'pull_request', 'check_suite'])
  assert.equal(await (await gateway.fetch(request('/mikka/api/webhooks/github/other?dpl=old'), env)).text(), 'old')
  env.GITHUB_WEBHOOK = null
  assert.equal((await gateway.fetch(request('/mikka/api/webhooks/github'), env)).status, 503)
  delete env.GITHUB_WEBHOOK
  assert.equal(await (await gateway.fetch(request('/mikka/api/webhooks/github?dpl=old'), env)).text(), 'old')
})

test('only a successful version read carries the digest of the serving gateway version', async () => {
  const header = 'x-mikka-gateway-version-sha256'
  const id = '7dc7671b-543a-4220-b8d3-58193190ef4b'
  const expected = createHash('sha256').update(id).digest('hex')
  const value = { build: 'source', overlaySha: 'official', minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null }
  let status = 200
  const env = { CURRENT_RELEASE: 'now', RELEASES: { now: 'APP' }, CF_VERSION_METADATA: { id }, APP: { fetch(input) {
    assert.equal(input.headers.has(header), false)
    return new Response(input.method === 'HEAD' ? null : JSON.stringify(value), {
      status, headers: { [header]: 'spoofed', 'cache-control': 'no-store' },
    })
  } } }
  const read = (path, method = 'GET') => gateway.fetch(request(path, { method, headers: { [header]: 'spoofed-client' } }), env)
  const get = await read('/mikka/api/version?dpl=stale')
  assert.equal(get.headers.get(header), expected)
  assert.deepEqual(await get.json(), value)
  const head = await read('/mikka/api/%76ersion', 'HEAD')
  assert.equal(head.headers.get(header), expected)
  assert.equal(head.headers.get('cache-control'), 'no-store')
  assert.equal(await head.text(), '')
  status = 503
  assert.equal((await read('/mikka/api/version')).headers.has(header), false)
  status = 200
  for (const binding of [undefined, { id: id.toUpperCase() }, { id: 'unknown' }]) {
    env.CF_VERSION_METADATA = binding
    assert.equal((await read('/mikka/api/version')).headers.has(header), false)
  }
  const stream = new Response(new ReadableStream(), { headers: { [header]: 'upstream-only' } })
  env.APP.fetch = input => { assert.equal(input.headers.get(header), 'spoofed-client'); return stream }
  for (const [path, method] of [['/mikka/api/version', 'POST'], ['/mikka/api/status', 'GET']]) {
    assert.equal(await read(path, method), stream)
  }
  await stream.body.cancel()
})

test('encoded route and asset names retain the same deployment and cache contract', async () => {
  const env = { CURRENT_RELEASE: 'new', RELEASES: { old: 'OLD', new: 'NEW' } }
  const seen = []
  const sources = { old: 'a'.repeat(40), new: 'b'.repeat(40) }
  for (const [id, binding] of Object.entries(env.RELEASES)) {
    const releaseEnv = services()
    releaseEnv.RELEASE_SHA = sources[id]
    releaseEnv.OVERLAY_SHA = 'c'.repeat(40)
    releaseEnv.API.fetch = async req => {
      const path = new URL(req.url).pathname
      seen.push([id, path])
      if (path === '/mikka/api/version') {
        assert.equal(req.method, 'GET')
        assert.equal(req.headers.has('cookie'), false)
        return Response.json({ build: sources[id], overlaySha: releaseEnv.OVERLAY_SHA, minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null })
      }
      assert.equal(await req.text(), 'existing stream request')
      return new Response(id)
    }
    releaseEnv.ASSETS.fetch = () => new Response(id)
    env[binding] = { fetch: req => release.fetch(req, releaseEnv) }
  }
  const stream = '/mikka/%61pi/agents/stream'
  const retained = await gateway.fetch(request(stream, { method: 'POST', headers: { 'x-deployment-id': 'old' }, body: 'existing stream request' }), env)
  assert.equal(await retained.text(), 'old')
  assert.deepEqual(seen, [['old', stream]])
  const stale = await gateway.fetch(request(stream + '?dpl=retired'), env)
  assert.equal(stale.status, 409)
  const conflict = await gateway.fetch(request(stream + '?dpl=new', { headers: { 'x-deployment-id': 'old' } }), env)
  assert.equal(conflict.status, 400)
  const file = await gateway.fetch(request('/mikka/assets/example%2Ejs?dpl=old'), env)
  assert.equal(await file.text(), 'old')
  assert.equal(file.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  for (const [route, method] of [['/mikka/%61pi/version', 'GET'], ['/mikka/api/%76ersion', 'HEAD']]) {
    const result = await gateway.fetch(request(route + '?dpl=old', { method, headers: { cookie: 'fixture' } }), env)
    assert.equal(result.headers.get('cache-control'), 'no-store, max-age=0')
    if (method === 'GET') assert.equal((await result.json()).build, sources.new)
    else assert.equal(await result.text(), '')
  }
  assert.deepEqual(seen, [['old', stream], ['new', '/mikka/api/version'], ['new', '/mikka/api/version']])
})

test('gateway rejects retired legacy desktop daemon requests and removed heartbeats at the edge without invoking any release Worker', async () => {
  const deviceId = '00000000-0000-4000-8000-000000000001'
  const forwarded = []
  const env = {
    CURRENT_RELEASE: 'new',
    RELEASES: { old: 'OLD', new: 'NEW' },
    OLD: { fetch: req => { forwarded.push(['OLD', req.method, new URL(req.url).pathname]); return new Response('old') } },
    NEW: { fetch: req => { forwarded.push(['NEW', req.method, new URL(req.url).pathname]); return new Response('new') } },
    GITHUB_WEBHOOK: { fetch: req => { forwarded.push(['GH', req.method, new URL(req.url).pathname]); return new Response('gh', { status: 202 }) } },
  }

  for (const [method, path, headers] of [
    ['GET', `/mikka/v1/devices/${deviceId}/commands`, { authorization: 'Bearer legacy', 'x-mikka-client-version': '0.0.524' }],
    ['GET', `/mikka/v1/devices/${deviceId}/runs`, { authorization: 'Bearer legacy', 'x-mikka-client-version': '0.0.357' }],
    ['GET', `/mikka/v1/devices/${deviceId}/gateway`, { authorization: 'Bearer legacy', 'x-mikka-client-version': '0.0.701' }],
    ['POST', `/mikka/v1/devices/${deviceId}/heartbeat`, { authorization: 'Bearer legacy', 'x-mikka-client-version': '0.0.701' }],
    ['POST', `/mikka/v1/runs/${deviceId}/events`, { authorization: 'Bearer legacy' }],
    ['POST', `/mikka/v1/devices/${deviceId}/report`, { authorization: 'Bearer legacy', 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.455' }],
  ]) {
    const res = await gateway.fetch(request(path, { method, headers }), env)
    assert.equal(res.status, 426, `${method} ${path}`)
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    assert.equal((await res.json()).code, 'daemonUpgradeRequired')
  }

  const gone = await gateway.fetch(request(`/mikka/v1/devices/${deviceId}/heartbeat`, {
    method: 'POST',
    headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.800' },
  }), env)
  assert.equal(gone.status, 410)
  assert.equal((await gone.json()).code, 'heartbeatRetired')
  assert.equal(forwarded.length, 0, 'no release or API Worker may be invoked for retired legacy daemons')

  const allowed = [
    ['POST', '/mikka/v1/devices/register', { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456' }],
    ['POST', `/mikka/v1/devices/${deviceId}/report`, { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.800' }],
    ['POST', '/mikka/v1/devices/enroll', { authorization: 'Bearer orv_fixture' }],
    ['POST', `/mikka/v1/internal/device-sessions/${deviceId}`, { authorization: 'Bearer push-secret' }],
    ['OPTIONS', `/mikka/v1/devices/${deviceId}/commands`, {}],
    ['GET', '/mikka/api/auth/get-session', {}],
    ['POST', '/mikka/api/rpc', {}],
    ['POST', '/mikka/api/webhooks/github', {}],
    ['GET', '/mikka/en/sign-in', {}],
  ]
  for (const [method, path, headers] of allowed) {
    const res = await gateway.fetch(request(path, { method, headers }), env)
    assert.ok(res.status === 200 || res.status === 202, `${method} ${path} -> ${res.status}`)
  }
  assert.equal(forwarded.length, allowed.length)
})
