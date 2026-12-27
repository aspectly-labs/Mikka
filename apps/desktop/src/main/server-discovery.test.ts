import test from 'node:test'
import assert from 'node:assert/strict'
import { probeServer } from './server-discovery'

const discovery = { name: 'Acme Mikka', version: '2026.11.6', edition: 'community', basePath: '/mikka', desktopProtocol: { min: 0, max: 1 }, signIn: { google: false, github: true, email: true } }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const options = (routes: Record<string, () => Response | Promise<Response>>, seen: string[] = []) => ({
  appVersion: '2026.10000.50', enforceMinimum: true,
  fetch: async (url: string, init: RequestInit) => {
    seen.push(url)
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    assert.equal(new Headers(init.headers).get('authorization'), null)
    assert.equal(new Headers(init.headers).get('x-mikka-api-version'), '1')
    const route = routes[url]
    if (!route) return new Response('<html>not found</html>', { status: 404, headers: { 'content-type': 'text/html' } })
    return route()
  },
})

test('invalid addresses and remote HTTP are rejected before any request', async () => {
  const seen: string[] = []
  const config = options({}, seen)
  for (const bad of ['', 'ftp://mikka.example.com', 'https://someone@mikka.example.com', 'https://mikka.example.com/?a=1', 'https://mikka.example.com/#x', 'mikka example', 42]) {
    assert.deepEqual(await probeServer(bad, config), { status: 'invalid_address' }, String(bad))
  }
  assert.deepEqual(await probeServer('http://mikka.example.com', config), { status: 'https_required' })
  assert.deepEqual(seen, [])
})

test('typed paths bind to one installation over HTTPS or loopback HTTP', async () => {
  const check = (input: string, base: string, basePath: string) => probeServer(input, options({
    [`${base}/api/desktop/discovery`]: () => json({ ...discovery, basePath, desktopProtocol: [1, 0], signIn: ['email'] }),
  }))
  const local = 'http://127.0.0.1:3100/mikka'
  const self = 'https://self.example/team-a'
  for (const [input, base] of [[' https://Mikka.Example.com:443/mikka/ ', 'https://mikka.example.com/mikka'], [local, local], [self, self]]) {
    const result = await check(input, base, new URL(base).pathname)
    assert.equal(result.status, 'ok')
    assert.equal(result.server.url, base)
    assert.deepEqual(result.server.signIn, { google: false, github: false, email: true })
  }
  assert.deepEqual(await check(self, self, '/team-b'), { status: 'not_mikka' })
})

test('discovery needs a name, version, edition, base path, protocol range and sign-in methods', async () => {
  const invalid = [{ name: '' }, { version: '' }, { edition: 'other' }, { basePath: '/../x' }, { desktopProtocol: { min: 2, max: 1 } }, { signIn: undefined }]
  for (const broken of [null, [], ...invalid.map(fields => ({ ...discovery, ...fields }))]) {
    const result = await probeServer('self.example', options({ 'https://self.example/api/desktop/discovery': () => json(broken) }))
    assert.deepEqual(result, { status: 'not_mikka' })
  }
})

test('a bare host finds the server under /mikka and keeps exactly the origin that answered', async () => {
  const seen: string[] = []
  const result = await probeServer('mikka.example.com', options({
    'https://mikka.example.com/api/version': () => json({ build: 'older', minDesktopVersion: null }),
    'https://mikka.example.com/mikka/api/desktop/discovery': () => json(discovery),
  }, seen))
  assert.deepEqual(result, { status: 'ok', server: { url: 'https://mikka.example.com/mikka', name: 'Acme Mikka', version: '2026.11.6', edition: 'community', signIn: { google: false, github: true, email: true } } })
  assert.deepEqual(seen, ['https://mikka.example.com/api/desktop/discovery', 'https://mikka.example.com/mikka/api/desktop/discovery'])
})

test('legacy detection follows reachable discovery paths and preserves the old-server result', async () => {
  const origin = 'https://older.example'
  const seen: string[] = []
  const old = { build: 'legacy', minDesktopVersion: null }
  const routes = {
    [`${origin}/api/desktop/discovery`]: () => { throw new TypeError('connection failed') },
    [`${origin}/api/version`]: () => json(old),
    [`${origin}/mikka/api/version`]: () => json(old),
  }
  assert.deepEqual(await probeServer(origin, options(routes, seen)), { status: 'server_update_required', version: null })
  assert.deepEqual(seen, [`${origin}/api/desktop/discovery`, `${origin}/mikka/api/desktop/discovery`, `${origin}/mikka/api/version`])
})

test('unreachable, not Mikka and a redirect stay distinct; a redirect is never followed', async () => {
  assert.deepEqual(await probeServer('https://down.example', { ...options({}), fetch: async () => { throw new TypeError('fetch failed') } }), { status: 'unreachable' })
  assert.deepEqual(await probeServer('https://blog.example', options({})), { status: 'not_mikka' })
  assert.deepEqual(await probeServer('https://moved.example/mikka', options({ 'https://moved.example/mikka/api/desktop/discovery': () => new Response(null, { status: 302, headers: { location: 'https://evil.example/mikka/api/desktop/discovery' } }) })), { status: 'not_mikka' })
})

test('version answers: server too old, app too old, and an older Mikka without discovery', async () => {
  const base = 'https://self.example/mikka'
  assert.deepEqual(await probeServer(base, options({ [`${base}/api/desktop/discovery`]: () => json({ ...discovery, desktopProtocol: { min: 0, max: 0 } }) })), { status: 'server_update_required', version: '2026.11.6' })
  assert.deepEqual(await probeServer(base, options({ [`${base}/api/desktop/discovery`]: () => json({ ...discovery, desktopProtocol: { min: 2, max: 2 }, minDesktopVersion: '2026.10000.90' }) })), { status: 'app_update_required', minimum: '2026.10000.90' })
  assert.deepEqual(await probeServer(base, options({ [`${base}/api/desktop/discovery`]: () => json({ ...discovery, minDesktopVersion: '2026.10000.90' }) })), { status: 'app_update_required', minimum: '2026.10000.90' })
  assert.deepEqual(await probeServer(base, options({ [`${base}/api/desktop/discovery`]: () => json({ version: 1, ok: false, error: { code: 'desktop_client_update_required' } }, 426) })), { status: 'app_update_required', minimum: null })
  assert.deepEqual(await probeServer(base, options({ [`${base}/api/version`]: () => json({ build: 'abc1234', minDesktopVersion: null }) })), { status: 'server_update_required', version: null })
})
