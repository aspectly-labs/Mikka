import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import release from './release.mjs'

const request = (path, init) => new Request(new URL(path, 'https://app.example'), init)
const services = () => ({
  API: { fetch: r => Response.json({ service: 'api', path: new URL(r.url).pathname }) },
  CLOUD: { fetch: r => Response.json({ service: 'cloud', path: new URL(r.url).pathname }) },
  ASSETS: { fetch: r => new Response(new URL(r.url).pathname === '/index.html' ? '<html lang="zh-CN">app</html>' : 'asset') },
})

test('the real sign-in shell declares shipped PNG, ICO and Apple icons', async () => {
  const shell = await readFile(new URL('../../apps/frontend/index.html', import.meta.url), 'utf8')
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
    const content = await readFile(new URL(`../../public${path}`, import.meta.url))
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

