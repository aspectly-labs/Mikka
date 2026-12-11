import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRendererActions, rendererActionContract } from '@mikka/protocol/renderer-actions'
import gateway from '../../../cloudflare/web/gateway.mjs'
import release from '../../../cloudflare/web/release.mjs'
import { gatewayConfig, prepareRelease } from '../../../cloudflare/web/prepare.mjs'
import { runRouteProbe } from '../../../scripts/ops/route-probe.mjs'

const request = (path, init) => new Request(new URL(path, 'https://app.example'), init)
const services = () => ({
  API: { fetch: r => Response.json({ service: 'api', path: new URL(r.url).pathname }) },
  CLOUD: { fetch: r => Response.json({ service: 'cloud', path: new URL(r.url).pathname }) },
  ASSETS: { fetch: r => new Response(new URL(r.url).pathname === '/index.html' ? '<html lang="zh-CN">app</html>' : 'asset') },
})

test('the real sign-in shell declares shipped PNG, ICO and Apple icons', async () => {
  const shell = await readFile(new URL('../../frontend/index.html', import.meta.url), 'utf8')
  const icons = [...shell.matchAll(/<link\b[^>]*rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"[^>]*>/g)]
    .map(match => match[1])
  assert.equal(icons.length, 5)
  assert.ok(icons.every(path => path.startsWith('/mikka/') && /\.(?:png|ico)$/.test(path)))
  assert.doesNotMatch(shell, /icon\.svg/)
  assert.match(shell, /<meta name="robots" content="noindex,nofollow"/)
  const env = services()
  env.ASSETS.fetch = async req => {
    const path = new URL(req.url).pathname
    if (path === '/index.html') return new Response(shell)
    const content = await readFile(new URL(`../../../public${path}`, import.meta.url))
    return new Response(content, { headers: { 'content-type': path.endsWith('.png') ? 'image/png' : 'image/x-icon' } })
  }
  const page = await release.fetch(request('/mikka/sign-in', { headers: { 'accept-language': 'en' } }), env)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<html lang="en"/)
  for (const path of icons) {
    const response = await release.fetch(request(path), env)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate')
    const bytes = Buffer.from(await response.arrayBuffer())
    if (path.endsWith('.png')) {
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      const size = path.endsWith('apple-icon.png') ? 180 : Number(/-(\d+)\.png$/.exec(path)[1])
      assert.equal(bytes.readUInt32BE(16), size)
      assert.equal(bytes.readUInt32BE(20), size)
    } else {
      assert.equal(bytes.readUInt32LE(0), 65536)
      assert.equal(bytes.readUInt16LE(4), 3)
    }
  }
})

test('official pages preserve localization, credential referrer policy, raw-index denial and GitHub setup', async () => {
  const env = services()
  const legacyPrefix = await release.fetch(request('/mikka/en/sign-in', { headers: { 'sec-fetch-dest': 'document' } }), env)
  assert.equal(legacyPrefix.status, 307)
  assert.equal(new URL(legacyPrefix.headers.get('location')).pathname, '/mikka/sign-in')
  // Two Set-Cookie headers survive the release Worker as two (phase 1 of the
  // locale cookie rename writes both names alike, packages/protocol/src/locale-cookie.mjs).
  assert.deepEqual(legacyPrefix.headers.getSetCookie(), ['mikka-locale=en; Max-Age=31536000; Path=/mikka; SameSite=Lax', 'NEXT_LOCALE=en; Max-Age=31536000; Path=/mikka; SameSite=Lax'])
  const legacy = await release.fetch(request('/mikka/sign-in', { headers: { 'sec-fetch-dest': 'document', cookie: 'NEXT_LOCALE=en' } }), env)
  assert.equal(legacy.status, 200)
  assert.match(await legacy.text(), /lang="en"/)
  assert.deepEqual(legacy.headers.getSetCookie(), ['mikka-locale=en; Max-Age=31536000; Path=/mikka; SameSite=Lax', 'NEXT_LOCALE=en; Max-Age=31536000; Path=/mikka; SameSite=Lax'])
  const current = await release.fetch(request('/mikka/sign-in', { headers: { 'sec-fetch-dest': 'document', cookie: 'mikka-locale=en; NEXT_LOCALE=en' } }), env)
  assert.deepEqual(current.headers.getSetCookie(), [], 'a browser holding both cookies gets no Set-Cookie')
  assert.equal(legacy.headers.get('cache-control'), 'no-store')
  assert.equal(legacy.headers.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=()')
  assert.equal((await release.fetch(request('/mikka/device'), env)).headers.get('referrer-policy'), 'no-referrer')
  for (const path of ['/mikka/index.html', '/mikka/%69ndex.html', '/mikka/.vite/manifest.json', '/mikka/renderer-manifest.json', '/mikka/_headers', '/outside/logo.svg']) {
    assert.equal((await release.fetch(request(path), env)).status, 404)
  }
  const setup = await release.fetch(request('/mikka?installation_id=123&state=mikka-gh.' + 'a'.repeat(36) + '.' + 'b'.repeat(43)), env)
  assert.equal(setup.status, 302)
  assert.equal(new URL(setup.headers.get('location')).pathname, '/mikka/cloud/v1/github/setup')
})

test('assets drop credentials, keep conditional requests, and only cache successful immutable files', async () => {
  const env = services()
  env.ASSETS.fetch = r => {
    assert.equal(r.headers.get('authorization'), null)
    assert.equal(r.headers.get('cookie'), null)
    assert.equal(r.headers.get('if-none-match'), '"hash"')
    const url = new URL(r.url)
    assert.equal(url.search, '')
    return new Response(null, { status: url.pathname.endsWith('missing.js') ? 404 : 304 })
  }
  for (const [path, cache] of [['/mikka/assets/hash.js?dpl=test','public, max-age=31536000, immutable'], ['/mikka/brand/mikka-app-icon-48.png','public, max-age=0, must-revalidate'], ['/mikka/assets/missing.js','no-store']]) {
    const response = await release.fetch(request(path, { headers: { authorization: 'fixture', cookie: 'fixture', 'if-none-match': '"hash"' } }), env)
    assert.equal(response.headers.get('cache-control'), cache)
  }
})

test('machine and private cloud paths preserve request identity, streaming bodies and backend status', async () => {
  for (const [path, binding] of [['/mikka/%61pi/agents/stream','API'], ['/.well-known/workflow/v1/step','API'], ['/mikka/cloud/v1/github/setup','CLOUD'], ['/mikka/%63loud/v1/github/setup','CLOUD']]) {
    const env = services(), input = request(path, { method: 'POST', body: 'fixture' })
    const source = new Response('data: event\n\n', { headers: { 'content-type': 'text/event-stream' } })
    env[binding].fetch = async r => { assert.equal(r, input); assert.equal(await r.text(), 'fixture'); return source }
    assert.equal(await release.fetch(input, env), source)
  }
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

test('gateway config can bind a discrete webhook service for both current and rollback gateways', () => {
  const retained = ['abcdef0-1-1', 'abcdef0-2-1']
  for (const current of retained) {
    const input = { current, retained }
    assert.ok(gatewayConfig(input).services.every(s => s.binding !== 'GITHUB_WEBHOOK'))
    assert.deepEqual(gatewayConfig({ ...input, githubWebhook: 'github-events' }).services.at(-1),
      { binding: 'GITHUB_WEBHOOK', service: 'github-events' })
    for (const githubWebhook of [null, '', 'https://example.test', 'mikka-app-gateway', 'mikka-app-release-' + current]) {
      assert.throws(() => gatewayConfig({ ...input, githubWebhook }), /WEB_GITHUB_WEBHOOK_SERVICE_INVALID/)
    }
  }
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

test('release config requires the official compiled shell, matching pins and private service bindings', async t => {
  const assets = await mkdtemp(join(tmpdir(), 'cf-web-'))
  t.after(() => rm(assets, { recursive: true, force: true }))
  const input = { sourceSha: 'abcdef0' + '0'.repeat(33), overlaySha: 'b'.repeat(40), id: 'abcdef0-1-1', assets, api: 'mikka-api-fixture', cloud: 'mikka-cloud-fixture' }
  const inventory = { version: 1, rendererBuild: 'a'.repeat(64), usedActions: ['issues.pollIssue'],
    modules: { issues: ['pollIssue', 'unusedAction'], internal: ['privateExport'] }, target: 'web', serverModules: [], inputs: ['components/slots/workspace-entry.tsx'] }
  const put = data => writeFile(join(assets, 'renderer-manifest.json'), JSON.stringify(data))
  const parent = await mkdtemp(join(tmpdir(), 'cf-web-publish-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  await put(inventory)
  await writeFile(join(assets, 'index.html'), '<script src="/mikka/assets/main.js?dpl=abcdef0-1-1"></script>')
  await assert.rejects(prepareRelease(input, parent), /OFFICIAL_UI_REQUIRED/)
  await put({ ...inventory, inputs: ['.hosted-ui/slots/auth-sso.tsx'] })
  await assert.rejects(prepareRelease(input, parent), /OFFICIAL_UI_REQUIRED/)
  await put({ ...inventory, inputs: ['.hosted-ui/routes/workspace-entry.tsx'] })
  const readyFromRoutes = await prepareRelease(input, parent)
  assert.equal(readyFromRoutes.vars.OVERLAY_SHA, input.overlaySha)
  await put({ ...inventory, inputs: ['.hosted-ui/slots/workspace-entry.tsx'] })
  await assert.rejects(prepareRelease({ ...input, id: 'abcdef0-2-1' }, parent), /PIN_MISMATCH/)
  await mkdir(join(assets, '.vite'))
  await writeFile(join(assets, '.vite', 'manifest.json'), '{}')
  await writeFile(join(assets, '_redirects'), '/old /new')
  const ready = await prepareRelease(input, parent)
  assert.deepEqual(ready.vars, { RELEASE_SHA: input.sourceSha, OVERLAY_SHA: input.overlaySha }, 'the Web release never freezes the mutable API source in its environment')
  assert.equal(ready.workers_dev, false)
  assert.equal(ready.preview_urls, false)
  assert.equal(ready.assets.run_worker_first, true)
  assert.equal(ready.assets.html_handling, 'none')
  assert.deepEqual((await readdir(ready.assets.directory)).sort(), ['index.html', 'renderer-actions.json'])
  const actions = JSON.parse(await readFile(join(ready.assets.directory, 'renderer-actions.json'), 'utf8'))
  assert.deepEqual(actions, { version: 1, target: 'web', rendererBuild: 'a'.repeat(64),
    usedActions: ['issues.pollIssue'], modules: { issues: ['pollIssue'] } })
  assert.equal(await readFile(join(ready.assets.directory, 'index.html'), 'utf8'), await readFile(join(assets, 'index.html'), 'utf8'))
  assert.ok((await readFile(join(assets, 'renderer-manifest.json'), 'utf8')).includes('.hosted-ui'))
  await assert.rejects(prepareRelease(input, assets), /OUTPUT_INSIDE_BUILD/)
  await writeFile(join(assets, 'chunk.js.map'), '{}')
  await assert.rejects(prepareRelease(input, parent), /sourceInOutput/)
  assert.throws(() => gatewayConfig({ current: 'new', retained: ['old'] }), /RETENTION_INVALID/)
  const routes = gatewayConfig({ current: input.id, retained: ['abcdef0-0-1', input.id] })
  assert.deepEqual(routes.version_metadata, { binding: 'CF_VERSION_METADATA' })
  assert.equal(routes.services[1].service, ready.name)
})

test('version reads public metadata afresh without caller authority; HEAD is bodyless', async () => {
  const source = 'a'.repeat(40), overlay = 'b'.repeat(40)
  const value = { build: source, overlaySha: overlay, minMobileBuild: 0, mobileUpdateUrl: 'itms-beta://app', minDesktopVersion: null }
  let calls = 0
  const env = { RELEASE_SHA: source, OVERLAY_SHA: overlay, API: { async fetch(req) {
    calls++
    assert.equal(req.headers.get('cookie'), null)
    assert.equal(req.headers.get('authorization'), null)
    assert.equal(req.headers.get('x-mikka-api-version'), '1')
    assert.equal(req.method, 'GET')
    assert.equal(new URL(req.url).search, '')
    return Response.json(value)
  } } }
  const first = await release.fetch(request('/mikka/api/version?dpl=old', { headers: { cookie: 'fixture', authorization: 'fixture', 'x-mikka-api-version': '999' } }), env)
  assert.deepEqual(await first.json(), { ...value, apiBuild: source, apiOverlaySha: overlay })
  const head = await release.fetch(request('/mikka/api/version', { method: 'HEAD' }), env)
  assert.equal(await head.text(), '')
  assert.equal(head.headers.get('cache-control'), 'no-store, max-age=0')
  assert.equal(calls, 2)
  assert.equal((await release.fetch(request('/mikka/api/version'), { ...env, RELEASE_SHA: 'not-a-source' })).status, 503)
  assert.equal(calls, 3)
})

test('version recovers from an invalid source, unavailable backend and invalid document, without caching failures', async () => {
  const source = 'a'.repeat(40), overlay = 'b'.repeat(40)
  const value = { build: source, overlaySha: overlay, minMobileBuild: 0, mobileUpdateUrl: 'itms-beta://app', minDesktopVersion: null }
  const replies = [Response.json({ ...value, overlaySha: 'not-a-source' }), Response.redirect('https://example.test/'),
    new Response('broken', { headers: { 'content-type': 'application/json' } }), Response.json({ ...value, unrecognized: true }), Response.json(value)]
  const env = { RELEASE_SHA: source, OVERLAY_SHA: overlay, API: { fetch: async () => replies.shift() } }
  for (let i = 0; i < 4; i++) assert.equal((await release.fetch(request('/mikka/api/version'), env)).status, 503)
  assert.deepEqual(await (await release.fetch(request('/mikka/api/version'), env)).json(), { ...value, apiBuild: source, apiOverlaySha: overlay })
})

test('separately deployed Web and API keep truthful source pins and compatibility fields', async () => {
  const web = 'a'.repeat(40), webOverlay = 'b'.repeat(40), api = 'c'.repeat(40), apiOverlay = 'd'.repeat(40)
  let value = { build: api, overlaySha: apiOverlay, minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null, apiVersion: 1, minApiVersion: 0 }
  let calls = 0
  const env = { RELEASE_SHA: web, OVERLAY_SHA: webOverlay,
    API: { fetch: () => { calls++; return Response.json(value) } } }
  const get = current => release.fetch(request('/mikka/api/version'), current)
  assert.deepEqual(await (await get(env)).json(), { ...value, build: web, overlaySha: webOverlay, apiBuild: api, apiOverlaySha: apiOverlay })
  assert.equal((await get(env)).status, 200)
  assert.equal(calls, 2)
  // A Web-only release keeps its own refresh identity and the unchanged API.
  const nextWeb = { ...env, RELEASE_SHA: 'e'.repeat(40) }
  assert.deepEqual(await (await get(nextWeb)).json(), { ...value, build: nextWeb.RELEASE_SHA, overlaySha: webOverlay, apiBuild: api, apiOverlaySha: apiOverlay })
  assert.equal(calls, 3)
  // The same warm Web binding observes an API-only update without any Web
  // config/version change, and then its rollback to the original API.
  value = { ...value, build: 'f'.repeat(40), overlaySha: '1'.repeat(40), minMobileBuild: 7 }
  assert.deepEqual(await (await get(nextWeb)).json(), { ...value, build: nextWeb.RELEASE_SHA, overlaySha: webOverlay, apiBuild: value.build, apiOverlaySha: value.overlaySha })
  value = { ...value, build: api, overlaySha: apiOverlay, minMobileBuild: 0 }
  assert.deepEqual(await (await get(nextWeb)).json(), { ...value, build: nextWeb.RELEASE_SHA, overlaySha: webOverlay, apiBuild: api, apiOverlaySha: apiOverlay })
  assert.equal(calls, 5, 'no successful response can hide an API update or rollback')
})

test('independent Web and API releases expose their own sources and observe API updates and rollback', async () => {
  const web = 'a'.repeat(40), webOverlay = 'b'.repeat(40), api = 'c'.repeat(40), apiOverlay = 'd'.repeat(40)
  let value = { build: api, overlaySha: apiOverlay, minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null }
  let calls = 0
  const env = { RELEASE_SHA: web, OVERLAY_SHA: webOverlay,
    API: { fetch: () => { calls++; return Response.json(value) } } }
  const read = current => release.fetch(request('/mikka/api/version'), current)
  const expected = current => ({ ...value, build: current.RELEASE_SHA, overlaySha: current.OVERLAY_SHA,
    apiBuild: value.build, apiOverlaySha: value.overlaySha })
  assert.deepEqual(await (await read(env)).json(), expected(env))
  const nextWeb = { ...env, RELEASE_SHA: 'e'.repeat(40) }
  assert.deepEqual(await (await read(nextWeb)).json(), expected(nextWeb), 'a Web-only update retains the real API identity')
  // These updates retain the exact same warm binding and Web configuration.
  value = { ...value, build: 'f'.repeat(40), overlaySha: '1'.repeat(40), minMobileBuild: 7 }
  assert.deepEqual(await (await read(nextWeb)).json(), expected(nextWeb), 'an API-only update is observed without replacing Web')
  value = { ...value, build: api, overlaySha: apiOverlay, minMobileBuild: 0 }
  assert.deepEqual(await (await read(nextWeb)).json(), expected(nextWeb), 'rollback restores the actual API pins and metadata')
  assert.equal(calls, 4, 'a successful read cannot hide an API update or rollback')
})

test('version validates all four source pins and retains the exact five-field API contract', async () => {
  const source = 'a'.repeat(40), overlay = 'b'.repeat(40)
  const value = { build: source, overlaySha: overlay, minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null }
  const cases = [
    { api: { ...value, build: 'invalid' }, web: { RELEASE_SHA: 'invalid' } },
    { api: { ...value, build: 'invalid' } },
    { api: { ...value, overlaySha: null } },
    { web: { RELEASE_SHA: 'invalid' } },
    { web: { OVERLAY_SHA: undefined } },
    { api: { ...value, unrecognized: true } },
    { api: { ...value, apiBuild: source, apiOverlaySha: overlay } },
    { api: { ...value, minMobileBuild: -1 } },
    { api: { ...value, mobileUpdateUrl: null } },
    { api: { ...value, minDesktopVersion: 1 } },
    { api: { build: source, overlaySha: overlay, minMobileBuild: 0, mobileUpdateUrl: '' } },
  ]
  for (const invalid of cases) {
    const env = { RELEASE_SHA: source, OVERLAY_SHA: overlay, ...invalid.web,
      API: { fetch: () => Response.json(invalid.api ?? value) } }
    const response = await release.fetch(request('/mikka/api/version'), env)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'deploymentVersionInvalid' })
  }
})

test('version compatibility metadata must be a complete valid pair and cannot expose unrecognized fields', async () => {
  const value = { build: 'a'.repeat(40), overlaySha: 'b'.repeat(40), minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null }
  for (const patch of [{ apiVersion: 1 }, { minApiVersion: 0 }, { apiVersion: 1, minApiVersion: 2 },
    { apiVersion: 1, minApiVersion: -1 }, { apiVersion: 1.5, minApiVersion: 0 },
    { apiVersion: '1', minApiVersion: 0 }, { apiVersion: 1, minApiVersion: 0, internal: 'must-not-publish' }]) {
    const env = { RELEASE_SHA: value.build, OVERLAY_SHA: value.overlaySha, API: { fetch: () => Response.json({ ...value, ...patch }) } }
    const response = await release.fetch(request('/mikka/api/version'), env)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'deploymentVersionInvalid' })
  }
})

test('rejected or stalled cold version reads free the upstream and an independent request can recover', async t => {
  const source = 'a'.repeat(40), overlay = 'b'.repeat(40)
  const value = { build: source, overlaySha: overlay, minMobileBuild: 0, mobileUpdateUrl: '', minDesktopVersion: null }
  let cancelled = false
  const env = { RELEASE_SHA: source, OVERLAY_SHA: overlay, API: { fetch: async () => new Response(new ReadableStream({
    cancel() { cancelled = true },
  }), { status: 502 }) } }
  const get = (e, init) => release.fetch(request('/mikka/api/version', init), e)
  const bad = await get(env)
  assert.equal(bad.status, 502)
  assert.equal(cancelled, true)
  assert.equal(bad.headers.get('cache-control'), 'no-store')
  env.API.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('upstream body already closed')) },
  }), { status: 429 })
  assert.equal((await get(env)).status, 429)

  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 5_000)
    return deadline.signal
  })
  const pending = () => {
    const started = Promise.withResolvers()
    env.API.fetch = req => {
      started.resolve()
      return new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }))
    }
    return started.promise
  }
  const route = request('/mikka/api/version')
  const ready = pending(), slow = release.fetch(route, env)
  await ready
  deadline.abort(new DOMException('Timed out', 'TimeoutError'))
  const failed = await slow
  assert.equal(route.signal.aborted, false)
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { error: 'deploymentVersionUnavailable' })
  timeout.mock.restore()

  const caller = new AbortController()
  const active = pending(), disconnected = get(env, { signal: caller.signal })
  await active
  caller.abort()
  await assert.rejects(disconnected, { name: 'AbortError' })
  env.API.fetch = async () => Response.json(value)
  assert.deepEqual(await (await get(env)).json(), { ...value, apiBuild: source, apiOverlaySha: overlay })
  env.API.fetch = () => new Response(null, { status: 502 })
  assert.equal((await get(env, { method: 'HEAD' })).status, 502, 'a prior successful read cannot hide a backend failure')
  env.API.fetch = async () => Response.json(value)
  assert.equal((await get(env, { method: 'HEAD' })).status, 200)
})

test('separate version bindings preserve their own metadata and private requests keep caller scope', async () => {
  const publicFields = { build: 'a'.repeat(40), overlaySha: 'b'.repeat(40), minMobileBuild: 0, minDesktopVersion: null }
  const scope = mobileUpdateUrl => ({
    RELEASE_SHA: publicFields.build, OVERLAY_SHA: publicFields.overlaySha,
    API: { async fetch(req) {
      if (req.method === 'GET' && new URL(req.url).pathname === '/mikka/api/version') {
        assert.equal(req.headers.get('authorization'), null)
        assert.equal(req.headers.get('cookie'), null)
        return Response.json({ ...publicFields, mobileUpdateUrl })
      }
      return new Response(req.headers.get('authorization'), { status: 202, headers: { 'cache-control': 'private, no-store' } })
    } },
  })
  const first = scope('itms-beta://first'), second = scope('itms-beta://second')
  for (const [env, link, tenant] of [[first, 'itms-beta://first', 'A'], [second, 'itms-beta://second', 'B'], [first, 'itms-beta://first', 'C']]) {
    const headers = { authorization: 'Bearer scope-' + tenant, cookie: 'workspace=' + tenant }
    const result = await release.fetch(request('/mikka/api/version', { headers }), env)
    assert.equal((await result.json()).mobileUpdateUrl, link)
    for (const path of ['/mikka/api/rpc', '/mikka/api/version']) {
      const reply = await release.fetch(request(path, { method: 'POST', headers, body: 'opaque' }), env)
      assert.equal(reply.status, 202)
      assert.equal(reply.headers.get('cache-control'), 'private, no-store')
      assert.equal(await reply.text(), headers.authorization)
    }
  }
})

test('published actions retain the compiler evidence and use the same deployment pin on the private-manifest 404', async () => {
  const compiled = { version: 1, target: 'web', rendererBuild: 'b'.repeat(64),
    usedActions: ['issues.pollIssue'], modules: { issues: ['pollIssue', 'unused'] } }
  const contract = rendererActionContract(compiled)
  for (const changed of [{ rendererBuild: 'wrong' }, { modules: {} },
    { modules: { issues: ['pollIssue', 'pollIssue'] } }, { usedActions: ['issues.unregistered'] }]) {
    assert.throws(() => rendererActionContract({ ...compiled, ...changed }))
  }
  const calls = []
  const result = await readRendererActions(async path => {
    calls.push(path)
    return path.includes('renderer-manifest') ? new Response(null, { status: 404 }) : Response.json(contract)
  }, '/mikka', 'abcdef0-1-1')
  assert.deepEqual(calls, ['/mikka/renderer-manifest.json?dpl=abcdef0-1-1', '/mikka/renderer-actions.json?dpl=abcdef0-1-1'])
  assert.deepEqual(await result.json(), contract)
  for (const status of [200, 401, 403, 500]) {
    let count = 0
    assert.equal((await readRendererActions(async () => { count++; return new Response(null, { status }) })).status, status)
    assert.equal(count, 1)
  }
})

test('a cold version HEAD returns the backend status while its body cancellation is pending', async () => {
  const started = Promise.withResolvers()
  const releaseBody = Promise.withResolvers()
  const cleanup = []
  const env = { API: { fetch: () => new Response(new ReadableStream({
    cancel() { started.resolve(); return releaseBody.promise },
  }), { status: 429 }) } }
  const pending = release.fetch(request('/mikka/api/version', { method: 'HEAD' }), env, {
    waitUntil(task) { cleanup.push(task) },
  })
  try {
    await started.promise
    const head = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))])
    assert.equal(head?.status, 429)
    assert.equal(head.body, null)
    assert.equal(cleanup.length, 1)
  } finally {
    releaseBody.resolve()
    await pending
    await Promise.all(cleanup)
  }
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
