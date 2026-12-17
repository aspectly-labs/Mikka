import assert from 'node:assert/strict'
import { test } from 'vitest'
import { basePath } from './app-paths.mjs'
import { parseRequestCookies } from './http-cookies.mjs'
import { localeCookies, localeCookiesCurrent, storedLocale } from './locale-cookie.mjs'
import { applySecurityHeaders, createHttpPolicy, isMachinePath, isPagePath, securityHeaders, trailingSlashRedirect } from './http-policy.mjs'

const request = (path = '/mikka', options = {}) => new Request(new URL(path, 'https://app.example'), options)
const render = async () => '<html lang="zh-CN"><body>page</body></html>'

function policy(overrides = {}) {
  return createHttpPolicy({
    parseMediaType: (accept, supported) => accept.includes('text/html') ? supported.at(-1) : supported[0],
    parseLanguages: value => value ? value.split(',').map(part => part.trim().split(';', 1)[0]) : [],
    matchLocales: (requested, available, fallback) => requested.find(tag => available.includes(tag))
      ?? (requested.some(tag => tag.toLowerCase().startsWith('en')) ? 'en' : fallback),
    ...overrides,
  })
}

test('application path, request cookie and locale cookie facts keep their exact compatibility semantics', () => {
  assert.equal(basePath, '/mikka')
  assert.deepEqual([...parseRequestCookies('one=1; empty=; bare; bad=%E0%A4%A; one=2; encoded=a%20b')], [['one', '2'], ['empty', ''], ['bare', 'true'], ['encoded', 'a b']])
  const read = name => ({ 'mikka-locale': undefined, NEXT_LOCALE: 'en' })[name]
  assert.equal(storedLocale(read), 'en')
  assert.equal(localeCookiesCurrent(name => undefined, 'en'), false)
  assert.deepEqual(localeCookies('en'), [
    'mikka-locale=en; Max-Age=31536000; Path=/mikka; SameSite=Lax',
    'NEXT_LOCALE=en; Max-Age=31536000; Path=/mikka; SameSite=Lax',
  ])
})

test('path classification and security headers preserve machine and sensitive-route behavior', () => {
  for (const path of ['/mikka/api/version', '/mikka/v1/runs', '/mikka/.well-known/x', '/%6dikka/api']) assert.equal(isMachinePath(path), true, path)
  for (const path of ['/mikka', '/mikka/settings']) assert.equal(isPagePath(path), true, path)
  for (const path of ['/api/version', '/mikka/assets/app.js', '/mikka/settings.json']) assert.equal(isPagePath(path), false, path)
  const sensitive = securityHeaders('/mikka/reset-password')
  assert.equal(sensitive.get('referrer-policy'), 'no-referrer')
  assert.equal(sensitive.get('cache-control'), 'no-store')
  const existing = securityHeaders('/mikka/settings', { 'referrer-policy': 'origin' })
  assert.equal(existing.get('referrer-policy'), 'origin')
  const response = applySecurityHeaders(request('/mikka/settings'), new Response('x', { headers: { 'content-type': 'text/plain' } }))
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
})

test('redirect policy preserves canonical, legacy-host, OAuth well-known, device and preview behavior', () => {
  assert.equal(trailingSlashRedirect(request('/mikka/settings/?x=1')).headers.get('location'), 'https://app.example/mikka/settings?x=1')
  assert.equal(trailingSlashRedirect(request('/mikka/api/version%2F?x=1')), undefined)
  assert.equal(policy().pageRedirect(request('/')).headers.get('location'), 'https://app.example/mikka')
  const bound = policy({ environment: () => ({ production: true, legacyHost: 'legacy.example', origin: 'https://app.example', edition: 'cloud' }) })
  assert.equal(bound.pageRedirect(request('/')).headers.get('location'), 'https://app.example/mikka')
  const legacy = bound.pageRedirect(new Request('https://legacy.example/settings?x=1'))
  assert.equal(legacy.status, 308)
  assert.equal(legacy.headers.get('location'), 'https://app.example/mikka/settings?x=1')
  assert.equal(bound.pageRedirect(request('/.well-known/oauth-protected-resource/mikka/api/mcp')).headers.get('location'), 'https://app.example/mikka/.well-known/oauth-protected-resource')
  const device = bound.pageRedirect(request('/mikka/devices?x=1'))
  assert.equal(new URL(device.headers.get('location')).pathname, '/mikka/settings')
  assert.equal(new URL(device.headers.get('location')).searchParams.get('section'), 'devices')
  const preview = bound.pageRedirect(request('/mikka/preview/settings?workspace=team&invite=1&secret=drop'))
  assert.equal(new URL(preview.headers.get('location')).pathname, '/mikka/settings/members')
  assert.equal(new URL(preview.headers.get('location')).search, '?workspace=team&invite=1')
})

test('injected locale negotiation drives explicit-link redirects, stored cookies and document response headers', async () => {
  const p = policy()
  const explicit = p.localizePage(request('/mikka/zh/settings?workspace=team', { headers: { 'sec-fetch-dest': 'document' } }))
  assert.equal(explicit.locale, 'zh-CN')
  assert.equal(explicit.redirect.headers.get('location'), 'https://app.example/mikka/settings?workspace=team')
  assert.equal(explicit.cookies.length, 2)

  const english = p.localizePage(request('/mikka/settings', { headers: { 'accept-language': 'en-US,en;q=0.9', 'sec-fetch-dest': 'document' } }))
  assert.equal(english.locale, 'en')
  assert.equal(english.cookies.length, 2)

  const stored = p.localizePage(request('/mikka/settings', { headers: { cookie: 'mikka-locale=zh-CN; NEXT_LOCALE=zh-CN', 'accept-language': 'en', 'sec-fetch-dest': 'document' } }))
  assert.equal(stored.locale, 'zh-CN')
  assert.equal(stored.cookies, undefined)

  const response = await p.pageResponse(request('/mikka/settings', { headers: { 'accept-language': 'en-US' } }), render)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('vary'), 'Accept-Language, Cookie')
  assert.match(await response.text(), /<html lang="en"/)

  const head = await p.pageResponse(request('/mikka/settings', { method: 'HEAD' }), render)
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.equal((await p.pageResponse(request('/mikka/settings', { method: 'POST' }), render)).status, 405)
  assert.equal((await p.pageResponse(request('/api/version'), render)).status, 404)
})

test('the factory fails closed without parsers and falls back when negotiation throws', () => {
  assert.throws(() => createHttpPolicy({}), /httpPolicy:dependenciesInvalid/)
  const p = policy({
    parseMediaType: () => { throw new Error('unsupported') },
    parseLanguages: () => { throw new Error('bad range') },
    matchLocales: () => { throw new Error('bad range') },
  })
  assert.equal(p.localizePage(request('/mikka/settings', { headers: { 'accept-language': '%' } })).locale, 'zh-CN')
})
