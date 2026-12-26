import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * The server runtime this repository owns after retiring Next.js, checked at
 * runtime rather than at the type level: the request-scoped cache, read-only
 * request headers, handler redirects, the deployment base path and the locale
 * rules used by server routes and redirects.
 *
 * `MIKKA_BASE_PATH` is read once when the module graph is first evaluated, so it
 * has to be set before the imports below. Serving under `/mikka` is the real
 * hosted shape, and it is also the case the default empty prefix cannot cover.
 */
process.env.MIKKA_BASE_PATH = '/mikka'

const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
const serverOnly = await import('../server-only')
const navigation = await import('./navigation')
const serverReact = await import('./react')
const serverRuntime = await import('./server')
const requestHeaders = await import('./headers')
const serverLocalized = await import('./localized-navigation')
const i18nServer = await import('../intl/i18n-server')

const scopeFor = (url: string, cookie?: string) =>
  createRequestScope(new Request(url, cookie ? { headers: { cookie } } : undefined))

test('the server boundary marker contributes no runtime exports', () => {
  // Its guarantee is enforced at build time: `apps/frontend` rejects any module
  // that resolves here. What matters at runtime is that importing it is inert,
  // so the marker can sit inside a server module without pulling anything in.
  assert.deepEqual(Object.keys(serverOnly), [])
})

test('a nested handler answer throws a marker the dispatcher turns into HTTP', () => {
  // Route handlers cannot return a location from nested code, so these throw
  // and `apps/api/src/application.ts` maps the marker onto a response. A wrong
  // status here becomes a wrong redirect for every caller at once.
  assert.throws(
    () => navigation.redirect('/sign-in'),
    (error: unknown) => error instanceof navigation.NavigationResponse
      && error.status === 307 && error.location === '/sign-in',
    'redirect is a 307 with its location',
  )
  assert.throws(
    () => navigation.notFound(),
    (error: unknown) => error instanceof navigation.NavigationResponse
      && error.status === 404 && error.location === undefined,
    'notFound carries no location',
  )
})

test('the server graph memoises cache calls per request, never across requests', () => {
  // The API build aliases bare `react` to this module, so every `cache()` call
  // in the server graph lands here. Sharing one memo across requests would leak
  // one user's authorised read into another's page.
  let calls = 0
  const counted = serverReact.cache((key: string) => {
    calls++
    return `${key}:${calls}`
  })

  const first = scopeFor('http://localhost/mikka/api/a')
  const answered = runRequestScope(first, () => [counted('k'), counted('k')])
  assert.deepEqual(answered, ['k:1', 'k:1'], 'the same argument within a request answers once')
  assert.equal(calls, 1)

  runRequestScope(first, () => counted('k'))
  assert.equal(calls, 1, 'a later call in the same request reuses the memo')

  const second = scopeFor('http://localhost/mikka/api/b')
  runRequestScope(second, () => counted('k'))
  assert.equal(calls, 2, 'a new request starts from an empty memo')

  assert.equal(counted('k'), 'k:3', 'outside a request the call passes straight through')
})

test('the server graph cache keeps a failed call failed instead of replaying it', () => {
  // A rejected read that silently retried would double a write or hide the
  // original error, so the memo stores the throw as well.
  let calls = 0
  const failing = serverReact.cache(() => {
    calls++
    throw new Error('nope')
  })
  const scope = scopeFor('http://localhost/mikka/api/c')
  runRequestScope(scope, () => assert.throws(() => failing(), /nope/))
  runRequestScope(scope, () => assert.throws(() => failing(), /nope/))
  assert.equal(calls, 1, 'the failure is remembered, not re-executed')
})

test('a request reads its own headers and cannot rewrite them', async () => {
  // `headers()` replaces the framework's read-only view. A handler that could
  // rewrite the request would change what the rest of its own request observes.
  await assert.rejects(
    () => requestHeaders.headers(),
    /outside a request scope/,
    'reading headers with no request in scope is an error, not an empty bag',
  )
  const scope = scopeFor('http://localhost/mikka/api/x', 'mikka-locale=en')
  await runRequestScope(scope, async () => {
    const seen = await requestHeaders.headers()
    assert.equal(seen.get('cookie'), 'mikka-locale=en', 'the scope carries the real request headers')
    assert.throws(() => seen.set('x', 'y'), /API_REQUEST_HEADERS_READONLY/)
    assert.throws(() => seen.append('x', 'y'), /API_REQUEST_HEADERS_READONLY/)
    assert.throws(() => seen.delete('cookie'), /API_REQUEST_HEADERS_READONLY/)
  })
})

test('server translations read the locale of the request in scope', async () => {
  const english = scopeFor('http://localhost/mikka/api/x', 'mikka-locale=en')
  assert.equal(await runRequestScope(english, () => i18nServer.getLocale()), 'en')
  const chinese = scopeFor('http://localhost/mikka/api/x')
  assert.equal(await runRequestScope(chinese, () => i18nServer.getLocale()), 'zh-CN')
})

test('the server request URL drops the deployment prefix exactly once', () => {
  // Handlers read `url.pathname` as the application path; the prefix belongs to
  // the browser bar, not to routing.
  const prefixed = new serverRuntime.RouteURL('http://localhost/mikka/dashboard')
  assert.equal(prefixed.pathname, '/dashboard')
  assert.equal(prefixed.basePath, '/mikka', 'the prefix is remembered so a redirect can put it back')
  const bare = new serverRuntime.RouteURL('http://localhost/dashboard')
  assert.equal(bare.pathname, '/dashboard')
  assert.equal(bare.basePath, '', 'an unprefixed deployment is left alone')
  for (const path of ['/mikka', '/mikka/']) assert.equal(new serverRuntime.RouteURL('http://localhost' + path).pathname, '/')
  for (const path of ['/elsewhere/dashboard', '/mikkabox']) assert.equal(new serverRuntime.RouteURL('http://localhost' + path).pathname, path)
})

test('server redirects stay unprefixed and keep the query', () => {
  assert.equal(serverLocalized.getPathname({ href: '/dashboard', locale: 'en' }), '/dashboard')
  assert.equal(serverLocalized.getPathname({ href: '/dashboard', locale: 'zh-CN' }), '/dashboard')
  assert.equal(
    serverLocalized.getPathname({ href: { pathname: '/search', query: { q: 'needle', tag: ['a', 'b'], skip: undefined, n: 2 }, hash: '#h' }, locale: 'en' }),
    '/search?q=needle&tag=a&tag=b&n=2#h',
  )
  assert.equal(serverLocalized.getPathname({ href: 'https://example.com/x', locale: 'en' }), 'https://example.com/x', 'an absolute URL is left alone')
  assert.throws(
    () => serverLocalized.redirect({ href: '/sign-in', locale: 'en' }),
    (error: unknown) => error instanceof navigation.NavigationResponse && error.status === 307 && error.location === '/sign-in',
  )
})

test('only a leading legacy locale is stripped from links and redirects', () => {
  for (const locale of ['en', 'zh-CN']) {
    for (const href of ['/', '/api/integrations/composio/connect?intent=coi_x', '/api/auth/session', '/sign-in?next=%2F',
      '/dashboard/en', '/dashboard?a=1#h', '//example.test/x']) {
      assert.equal(serverLocalized.getPathname({ href, locale }), href)
    }
    assert.equal(serverLocalized.getPathname({ href: '/' + locale }), '/')
    assert.equal(serverLocalized.getPathname({ href: '/' + locale + '/settings?section=general#top' }), '/settings?section=general#top')
  }
  assert.equal(serverLocalized.getPathname({ href: { pathname: '/', query: { q: 'only-query' } } }), '/?q=only-query')
})
