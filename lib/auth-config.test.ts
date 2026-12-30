import assert from 'node:assert/strict'
import { test } from 'node:test'
import { betterAuth } from 'better-auth'
import { bearer, oAuthProxy } from 'better-auth/plugins'
import { humanSessionHeaders } from './desktop-rpc/handler'
import { readFreshSessionsInScope, withFreshSession, SESSION_OPTIONS } from './fresh-session'
import { authOAuthProxyOptions as configuredAuthOAuthProxyOptions, authTrustedOrigins as configuredAuthTrustedOrigins, authEffectiveTrustedOrigins, resolveAppOrigin } from './auth-config'

// Existing hosted behavior remains strict; a community deployment is tested separately.
const authTrustedOrigins = (env: Record<string, string | undefined>) => configuredAuthTrustedOrigins({ MIKKA_EDITION: 'cloud', ...env })
const authOAuthProxyOptions = (env: Record<string, string | undefined>) => configuredAuthOAuthProxyOptions({ MIKKA_EDITION: 'cloud', ...env })

test('community trusts the exact mobile scheme only when configured; cloud retains its current mobile default', () => {
  const env = { MIKKA_EDITION: 'community', BETTER_AUTH_URL: 'https://self.example' }
  assert.deepEqual(authEffectiveTrustedOrigins(env), ['https://self.example'])
  assert.deepEqual(authEffectiveTrustedOrigins({ ...env, AUTH_TRUSTED_ORIGINS: 'mikka://,https://self.example,mikka://' }), ['https://self.example', 'mikka://'])
  assert.ok(authEffectiveTrustedOrigins({ ...env, MIKKA_EDITION: 'cloud' }).includes('mikka://'))
  for (const value of ['mikka://app', 'mikka://*', 'mikka:///callback', 'mikka://?target=other', 'other://']) {
    assert.throws(() => authEffectiveTrustedOrigins({ ...env, AUTH_TRUSTED_ORIGINS: value }))
  }
  assert.throws(() => authEffectiveTrustedOrigins({ ...env, BETTER_AUTH_URL: 'mikka://' }))
})

test('community cannot borrow the hosted OAuth proxy or enable one with a partial setting', () => {
  for (const value of [{ BETTER_AUTH_OAUTH_PROXY_URL: 'https://app.aspectlylabs.com' }, { BETTER_AUTH_OAUTH_PROXY_SECRET: 'fixture-proxy-secret' }]) {
    assert.throws(() => configuredAuthOAuthProxyOptions(value), /SELF_HOSTED_OAUTH_PROXY_UNSUPPORTED/)
  }
  assert.equal(configuredAuthOAuthProxyOptions({ BETTER_AUTH_URL: 'https://self.example' }), undefined)
})

test('real Better Auth uses each community server OAuth callback without the hosted proxy', async () => {
  for (const origin of ['https://self.example.test', 'http://localhost:3030']) {
    const env = { BETTER_AUTH_URL: origin, MIKKA_EDITION: 'community' }
    const auth = betterAuth({
      baseURL: resolveAppOrigin(env), basePath: '/mikka/api/auth',
      secret: 'fixture-community-secret-with-sufficient-entropy',
      trustedOrigins: authEffectiveTrustedOrigins(env), logger: { disabled: true },
      socialProviders: { google: { clientId: 'fixture-google', clientSecret: 'fixture-secret' },
        github: { clientId: 'fixture-github', clientSecret: 'fixture-secret' } },
    })
    for (const provider of ['google', 'github']) {
      const response = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-in/social`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ provider, callbackURL: `${origin}/mikka/api/desktop/return`, disableRedirect: true }),
      }))
      assert.equal(response.status, 200)
      const authorization = new URL((await response.json()).url)
      assert.equal(authorization.searchParams.get('redirect_uri'), `${origin}/mikka/api/auth/callback/${provider}`)
      assert.ok(authorization.searchParams.get('state'))
      assert.ok(response.headers.get('set-cookie'))
    }
  }
})

test('community email sessions authenticate locally and foreign browser origins remain refused', async () => {
  const origin = 'https://self-email.example.test'
  const auth = betterAuth({
    baseURL: origin, basePath: '/mikka/api/auth', secret: 'fixture-email-secret-with-sufficient-entropy',
    trustedOrigins: authEffectiveTrustedOrigins({ BETTER_AUTH_URL: origin }),
    emailAndPassword: { enabled: true }, plugins: [bearer()], logger: { disabled: true },
  })
  const response = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-up/email`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Local user', email: 'local-desktop@example.test', password: 'fixture-password-123' }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  const session = await auth.api.getSession({ headers: new Headers({ authorization: `Bearer ${body.token}` }) })
  assert.equal(session?.user.id, body.user.id)
  const denied = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-out`, {
    method: 'POST', headers: { origin: 'https://attacker.example', cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; '), 'content-type': 'application/json' }, body: '{}',
  }))
  assert.equal(denied.status, 403)
})

test('real SDK signed native sessions pass human REST freshness and retain revocation and cookie isolation', async () => {
  const origin = 'https://native-human.example.test'
  const auth = betterAuth({ baseURL: origin, basePath: '/mikka/api/auth',
    secret: 'fixture-native-human-secret-with-sufficient-entropy', trustedOrigins: [origin],
    emailAndPassword: { enabled: true }, plugins: [bearer()], session: SESSION_OPTIONS, logger: { disabled: true } })
  const response = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-up/email`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Fixture', email: 'native-human@example.test', password: 'fixture-password-123' }),
  }))
  assert.equal(response.status, 200)
  const user = (await response.json()).user
  const token = response.headers.get('set-auth-token')!
  assert.ok(token?.endsWith('='), 'the real SDK emits a padded signed bearer')
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const request = (authorization: string) => new Request(`${origin}/mikka/api/integrations/mcp`, {
    method: 'PATCH', headers: { origin, authorization, cookie }, body: '{}',
  })
  const headers = humanSessionHeaders(request(`Bearer ${token}`))
  assert.ok(headers, 'human REST must admit the SDK signed bearer format')
  assert.equal(headers.has('cookie'), false)
  readFreshSessionsInScope(auth.api, { cookieName: async () => (await auth.$context).authCookies.sessionData.name })
  const read = (input: Headers) => withFreshSession(() => auth.api.getSession({ headers: input }))
  assert.equal((await read(headers))?.user.id, user.id)
  const tampered = humanSessionHeaders(request(`Bearer ${token.slice(0, -3)}xxx`))!
  assert.equal(await read(tampered), null, 'an invalid signature cannot borrow the browser cookie')
  for (const prefix of ['mkp_', 'mka_', 'mkr_']) assert.equal(humanSessionHeaders(request(`Bearer ${prefix}${'a'.repeat(43)}`)), null)
  const logout = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-out`, {
    method: 'POST', headers: { origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
  }))
  assert.equal(logout.status, 200)
  assert.equal(await read(headers), null, 'the fresh human boundary observes actual session revocation')
})

test('community production permits its exact loopback origin without allowing cleartext network origins', () => {
  for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.deepEqual(configuredAuthTrustedOrigins({ NODE_ENV: 'production', BETTER_AUTH_URL: origin }), [origin])
  }
  for (const origin of ['http://example.com', 'http://localhost.attacker.com', 'http://10.0.0.5:3000']) {
    assert.throws(() => configuredAuthTrustedOrigins({ NODE_ENV: 'production', BETTER_AUTH_URL: origin }))
  }
})

const hub = 'https://app.aspectlylabs.com'
const preview = 'https://mikka-preview.example.com'
const proxyEnv = { BETTER_AUTH_OAUTH_PROXY_URL: hub, BETTER_AUTH_OAUTH_PROXY_SECRET: 'test-only-shared-proxy-secret-with-entropy' }

test('Preview chooses its deployment origin and keeps explicit configuration authoritative', () => {
  const env = { VERCEL_URL: 'mikka-preview.example.com', VERCEL_PROJECT_PRODUCTION_URL: 'app.aspectlylabs.com', VERCEL_ENV: 'preview' }
  assert.equal(resolveAppOrigin(env), preview)
  assert.equal(resolveAppOrigin({ ...env, BETTER_AUTH_URL: `${hub}/` }), hub)
  assert.equal(resolveAppOrigin({ ...env, VERCEL_ENV: 'production' }), hub)
  assert.equal(resolveAppOrigin({ V0_RUNTIME_URL: preview }), preview)
  assert.equal(resolveAppOrigin({ CF_PAGES_URL: preview }), preview)
  assert.equal(resolveAppOrigin({}), undefined)
})

test('trusts exact configured cloud origins in production and validates origin syntax', () => {
  assert.deepEqual(authTrustedOrigins({ NODE_ENV: 'production', VERCEL_URL: 'mikka-preview.example.com', V0_BUILD_URL: 'https://mikka-v0.example.com', CF_PAGES_URL: 'https://mikka-cf.example.com', AUTH_TRUSTED_ORIGINS: `${hub}, https://*.preview.example.com` }), [preview, 'https://mikka-v0.example.com', 'https://mikka-cf.example.com', hub, 'https://*.preview.example.com'])
  for (const value of ['http://localhost:3000', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com?query=1', 'https://example.com#fragment', 'https://*']) {
    assert.throws(() => authTrustedOrigins({ AUTH_TRUSTED_ORIGINS: value }))
  }
  assert.deepEqual(authTrustedOrigins({}), [])
})

test('proxy requires both explicit settings and an HTTPS hub origin', () => {
  assert.deepEqual(authOAuthProxyOptions(proxyEnv), { productionURL: hub, secret: proxyEnv.BETTER_AUTH_OAUTH_PROXY_SECRET })
  assert.equal(authOAuthProxyOptions({ BETTER_AUTH_OAUTH_PROXY_URL: hub }), undefined)
  assert.equal(authOAuthProxyOptions({ BETTER_AUTH_OAUTH_PROXY_SECRET: 'test-only' }), undefined)
  assert.throws(() => authOAuthProxyOptions({ ...proxyEnv, BETTER_AUTH_OAUTH_PROXY_URL: 'http://localhost:3000' }))
  assert.throws(() => authOAuthProxyOptions({ ...proxyEnv, BETTER_AUTH_OAUTH_PROXY_URL: 'https://*.example.com' }))
})

test('development and hosted CI allow only HTTP loopback origins; the proxy hub always requires HTTPS', () => {
  for (const origin of ['http://localhost:3100', 'http://127.0.0.1:3100', 'http://[::1]:3100']) {
    assert.deepEqual(authTrustedOrigins({ NODE_ENV: 'development', BETTER_AUTH_URL: origin }), [origin])
    assert.deepEqual(authTrustedOrigins({ CI: 'true', BETTER_AUTH_URL: origin }), [origin])
    assert.throws(() => authTrustedOrigins({ BETTER_AUTH_URL: origin }))
    assert.throws(() => authTrustedOrigins({ NODE_ENV: 'production', BETTER_AUTH_URL: origin }))
    assert.throws(() => authTrustedOrigins({ CI: 'false', BETTER_AUTH_URL: origin }))
    assert.throws(() => authOAuthProxyOptions({ ...proxyEnv, CI: 'true', BETTER_AUTH_OAUTH_PROXY_URL: origin }))
    assert.throws(() => authOAuthProxyOptions({ ...proxyEnv, NODE_ENV: 'development', BETTER_AUTH_OAUTH_PROXY_URL: origin }))
  }
  for (const mode of [{ CI: 'true' }, { NODE_ENV: 'development' }]) {
    for (const origin of ['http://preview.example.com', 'http://localhost.attacker.com', 'http://127.0.0.2:3000', 'http://localhost:3000/path']) {
      assert.throws(() => authTrustedOrigins({ ...mode, BETTER_AUTH_URL: origin }))
    }
  }
})

test('local test mode allows HTTP loopback origins only with a loopback *_e2e database', () => {
  const db = 'postgresql://e2e:local@127.0.0.1:5432/mikka_e2e'
  const local = { NODE_ENV: 'production', MIKKA_LOCAL_TEST_ACCOUNTS: '1', E2E_DATABASE_URL: db, MIKKA_DATABASE_URL: db, BETTER_AUTH_URL: 'http://localhost:3100' }
  assert.deepEqual(authTrustedOrigins(local), ['http://localhost:3100'])
  for (const remote of ['postgresql://u:p@db.example.com/mikka_e2e', 'postgresql://u:p@ep-autumn-fire.neon.tech/mikka_e2e', 'postgresql://u:p@127.0.0.1/orvilo_mvp'])
    assert.throws(() => authTrustedOrigins({ ...local, MIKKA_DATABASE_URL: remote }))
  for (const patch of [{ MIKKA_LOCAL_TEST_ACCOUNTS: undefined }, { VERCEL: '1' }, { VERCEL_ENV: 'preview' }, { BETTER_AUTH_URL: 'http://preview.example.com' }])
    assert.throws(() => authTrustedOrigins({ ...local, ...patch }))
})

function previewAuth() {
  const env = { ...proxyEnv, BETTER_AUTH_URL: preview, AUTH_TRUSTED_ORIGINS: 'https://*.preview.example.com' }
  return betterAuth({
    baseURL: resolveAppOrigin(env),
    basePath: '/mikka/api/auth',
    secret: 'test-only-environment-secret-with-sufficient-entropy',
    trustedOrigins: authTrustedOrigins(env),
    socialProviders: { google: { clientId: 'test-client', clientSecret: 'test-secret' } },
    plugins: [oAuthProxy(authOAuthProxyOptions(env)!)],
    logger: { disabled: true },
  })
}

test('real Better Auth Preview initiation sends Google to the stable hub callback', async () => {
  const auth = previewAuth()
  const response = await auth.handler(new Request(`${preview}/mikka/api/auth/sign-in/social`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: preview },
    body: JSON.stringify({ provider: 'google', callbackURL: '/mikka', disableRedirect: true }),
  }))
  assert.equal(response.status, 200)
  const result = await response.json()
  const providerURL = new URL(result.url)
  assert.equal(providerURL.searchParams.get('redirect_uri'), `${hub}/mikka/api/auth/callback/google`)
  assert.ok(providerURL.searchParams.get('state'))
  assert.ok(response.headers.get('set-cookie'))
})

test('local development can initiate Google login directly or through the fixed hub', async () => {
  const origin = 'http://localhost:3000'
  for (const proxy of [false, true]) {
    const env = { NODE_ENV: 'development', BETTER_AUTH_URL: origin, ...(proxy ? proxyEnv : {}) }
    const options = authOAuthProxyOptions(env)
    const auth = betterAuth({
      baseURL: resolveAppOrigin(env), basePath: '/mikka/api/auth',
      secret: 'test-only-local-secret-with-sufficient-entropy',
      trustedOrigins: authTrustedOrigins(env),
      socialProviders: { google: { clientId: 'test-client', clientSecret: 'test-secret' } },
      plugins: options ? [oAuthProxy(options)] : [], logger: { disabled: true },
    })
    const response = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-in/social`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ provider: 'google', callbackURL: '/mikka', disableRedirect: true }),
    }))
    assert.equal(response.status, 200)
    const providerURL = new URL((await response.json()).url)
    assert.equal(providerURL.searchParams.get('redirect_uri'), `${proxy ? hub : origin}/mikka/api/auth/callback/google`)
    assert.ok(response.headers.get('set-cookie'))
    assert.doesNotMatch(response.headers.get('set-cookie')!, /;\s*(?:Secure|Partitioned)(?:;|$)/i)
  }
})

test('real Better Auth rejects foreign origins and lookalike callback hosts', async () => {
  const auth = previewAuth()
  const context = await auth.$context
  assert.equal(context.isTrustedOrigin('https://branch.preview.example.com'), true)
  for (const origin of ['https://unrelated.vercel.app', 'https://branch.preview.example.com.attacker.com', 'http://branch.preview.example.com']) {
    assert.equal(context.isTrustedOrigin(origin), false)
    const response = await auth.handler(new Request(`${preview}/mikka/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie: 'probe=1' },
      body: JSON.stringify({ provider: 'google', callbackURL: origin, disableRedirect: true }),
    }))
    assert.equal(response.status, 403)
  }
})

test('Vercel branch aliases can sign out an authenticated session without trusting other deployments', async () => {
  const deployment = 'https://mikka-unique-deployment-mikka-dev.vercel.app'
  const branch = 'https://mikka-git-codex-cloud-preview-secrets-mikka-dev.vercel.app'
  const env = { VERCEL_ENV: 'preview', VERCEL_URL: new URL(deployment).host, VERCEL_BRANCH_URL: new URL(branch).host }
  assert.equal(resolveAppOrigin(env), deployment)
  const auth = betterAuth({
    baseURL: resolveAppOrigin(env), basePath: '/mikka/api/auth',
    secret: 'test-only-branch-alias-secret-with-sufficient-entropy',
    emailAndPassword: { enabled: true }, trustedOrigins: authTrustedOrigins(env), logger: { disabled: true },
  })
  const signedIn = await auth.api.signUpEmail({
    body: { name: 'Preview User', email: 'alias@example.com', password: 'test-only-preview-password' }, asResponse: true,
  })
  assert.equal(signedIn.status, 200)
  const cookie = signedIn.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const session = await auth.handler(new Request(`${branch}/mikka/api/auth/get-session`, { headers: { cookie } }))
  assert.equal((await session.json()).user.email, 'alias@example.com')
  for (const origin of ['https://unrelated.vercel.app', branch]) {
    const signedOut = await auth.handler(new Request(`${branch}/mikka/api/auth/sign-out`, {
      method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}',
    }))
    assert.equal(signedOut.status, origin === branch ? 200 : 403)
    if (origin === branch) assert.deepEqual(await signedOut.json(), { success: true })
  }
})

test('v0 hosts and local development complete signed proxy login through a hub that trusts only itself', async (t) => {
  const tokenEndpoint = 'https://github.com/login/oauth/access_token'
  const providerRequests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    providerRequests.push(url)
    if (url === tokenEndpoint) return Response.json({ access_token: 'test-provider-access-token', token_type: 'bearer', scope: 'read:user,user:email' })
    if (url === 'https://api.github.com/user') return Response.json({ id: 123, login: 'preview-user', name: 'Preview User', email: 'preview@example.com' })
    if (url === 'https://api.github.com/user/emails') return Response.json([{ email: 'preview@example.com', primary: true, verified: true }])
    throw new Error(`Unexpected provider request: ${url}`)
  })
  function cloudAuth(env: Record<string, string>) {
    return betterAuth({
      baseURL: resolveAppOrigin(env), basePath: '/mikka/api/auth',
      secret: `test-only-independent-main-secret-${resolveAppOrigin(env)}`,
      trustedOrigins: authTrustedOrigins(env),
      socialProviders: { github: { clientId: 'test-client', clientSecret: 'test-client-secret' } },
      plugins: [oAuthProxy(authOAuthProxyOptions(env)!)],
      logger: { disabled: true },
    })
  }
  const hubAuth = cloudAuth({ ...proxyEnv, BETTER_AUTH_URL: hub })
  const hubContext = await hubAuth.$context
  assert.deepEqual([...new Set(hubContext.trustedOrigins)], [hub])
  const origins = ['https://ios-kn1ogl39.v0.build', 'https://ios-next-preview.v0.build', 'http://localhost:3000', 'http://127.0.0.1:3000']
  for (const origin of origins) {
    assert.equal(hubContext.isTrustedOrigin(origin), false)
    const auth = cloudAuth({ ...proxyEnv, NODE_ENV: 'development', ...(origin.startsWith('http:') ? { BETTER_AUTH_URL: origin } : { V0_RUNTIME_URL: origin }) })
    const initiation = await auth.handler(new Request(`${origin}/mikka/api/auth/sign-in/social`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ provider: 'github', callbackURL: '/mikka', disableRedirect: true }),
    }))
    assert.equal(initiation.status, 200)
    const providerURL = new URL((await initiation.json()).url)
    assert.equal(providerURL.searchParams.get('redirect_uri'), `${hub}/mikka/api/auth/callback/github`)
    const callback = new URL(`${hub}/mikka/api/auth/callback/github`)
    callback.search = new URLSearchParams({ code: 'test-provider-code', state: providerURL.searchParams.get('state')! }).toString()
    const forgedCallback = new URL(callback)
    forgedCallback.searchParams.set('state', 'not-a-valid-encrypted-proxy-state')
    const requestsBeforeForgery = providerRequests.length
    const rejected = await hubAuth.handler(new Request(forgedCallback))
    assert.equal(new URL(rejected.headers.get('location')!).origin, hub)
    assert.equal(providerRequests.length, requestsBeforeForgery)
    const relayed = await hubAuth.handler(new Request(callback))
    assert.equal(relayed.status, 302)
    const completionURL = new URL(relayed.headers.get('location')!)
    assert.equal(completionURL.origin, origin)
    assert.equal(completionURL.pathname, '/mikka/api/auth/callback/github/oauth-proxy')
    assert.ok(completionURL.searchParams.get('profile'))
    assert.equal(relayed.headers.get('set-cookie'), null)
    const cookie = initiation.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const completed = await auth.handler(new Request(completionURL, { headers: { cookie } }))
    assert.equal(completed.status, 302)
    assert.equal(completed.headers.get('location'), '/mikka')
    const sessionCookie = completed.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const session = await auth.handler(new Request(`${origin}/mikka/api/auth/get-session`, { headers: { cookie: sessionCookie } }))
    assert.equal((await session.json()).user.email, 'preview@example.com')
  }
  assert.equal(providerRequests.filter(url => url === tokenEndpoint).length, origins.length)
})

test('local test-account mode allows HTTP loopback only with its switch and a loopback *_e2e database', () => {
  const local = 'postgresql://e2e:e2e-local-only@127.0.0.1:5432/mikka_e2e'
  const mode = { NODE_ENV: 'production', MIKKA_LOCAL_TEST_ACCOUNTS: '1', E2E_DATABASE_URL: local, MIKKA_DATABASE_URL: local, DATABASE_URL: local }
  // Local mode + loopback origin: allowed.
  for (const origin of ['http://localhost:3100', 'http://127.0.0.1:3100', 'http://[::1]:3100'])
    assert.deepEqual(authTrustedOrigins({ ...mode, BETTER_AUTH_URL: origin }), [origin])
  // Local mode + a non-loopback HTTP origin: refused.
  for (const origin of ['http://mikka.example.com', 'http://10.0.0.5:3100', 'http://localhost.example.com'])
    assert.throws(() => authTrustedOrigins({ ...mode, BETTER_AUTH_URL: origin }), /Auth origins must be HTTPS/)
  // Production without the local mode + loopback origin: refused, as before.
  assert.throws(() => authTrustedOrigins({ NODE_ENV: 'production', BETTER_AUTH_URL: 'http://localhost:3100' }), /Auth origins must be HTTPS/)
  // The switch alone, or any non-local or non-_e2e database, keeps production behaviour.
  const remote = 'postgresql://user:secret@ep-example.neon.tech:5432/mikka_e2e'
  for (const env of [
    { ...mode, MIKKA_LOCAL_TEST_ACCOUNTS: undefined },
    { ...mode, MIKKA_LOCAL_TEST_ACCOUNTS: 'true' },
    { ...mode, E2E_DATABASE_URL: undefined },
    { ...mode, DATABASE_URL: remote },
    { ...mode, MIKKA_DATABASE_URL: remote },
    { ...mode, ORVILO_DATABASE_URL: remote },
    { ...mode, E2E_DATABASE_URL: 'postgresql://e2e:e2e-local-only@127.0.0.1:5432/orvilo_mvp' },
  ]) assert.throws(() => authTrustedOrigins({ ...env, BETTER_AUTH_URL: 'http://localhost:3100' }), /Auth origins must be HTTPS/)
})
