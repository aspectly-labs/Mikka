import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

let oidcUnavailable = true
let upstreamStatus = 200
let expectedAuthorization = 'Bearer test-vercel-oidc-token'
let fetchCount = 0

mock.module('@vercel/oidc', { namedExports: { getVercelOidcToken: async () => {
  if (oidcUnavailable) throw new Error('unconfigured')
  return 'test-vercel-oidc-token'
} } })
mock.module('@/lib/api-auth', { namedExports: { auth: { api: { getSession: async () => ({ user: { id: 'fixture-user' } }) } } } })
mock.module('@/lib/request-log', { namedExports: { noteLogUser: () => {}, noteLogRpcAction: () => {}, withRequestLog: (_path: string, handler: unknown) => handler } })
const { GET } = await import('./route')

test('skills catalog requires deployment OIDC and preserves authenticated access', async t => {
  fetchCount = 0
  t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) => {
    assert.equal(input.origin, 'https://skills.sh')
    fetchCount += 1
    assert.equal(new Headers(options.headers).get('authorization'), expectedAuthorization)
    assert.equal(options.redirect, 'error')
    return upstreamStatus === 200 ? Response.json({ data: [] }) : new Response('private provider error', { status: upstreamStatus })
  })
  const request = new Request('https://self-hosted.example.test/mikka/api/skills/search?q=typescript')

  const missingIdentity = await GET(request)
  assert.equal(missingIdentity.status, 503)
  assert.deepEqual(await missingIdentity.json(), { error: 'skills_search_identity_unavailable' })
  assert.equal(fetchCount, 0, 'must not make an unauthenticated upstream request')

  oidcUnavailable = false
  const available = await GET(request)
  assert.deepEqual(await available.json(), { data: [], hasMore: false })
  assert.equal(fetchCount, 1)

  upstreamStatus = 401
  const rejectedIdentity = await GET(request)
  assert.equal(rejectedIdentity.status, 503)
  assert.deepEqual(await rejectedIdentity.json(), { error: 'skills_search_identity_rejected' })
  assert.equal(fetchCount, 2)
})

test('skills catalog accepts explicit token off Vercel and NEVER forwards Cloudflare/AWS workload identity tokens to skills.sh', async t => {
  const savedToken = process.env.SKILLS_CATALOG_API_TOKEN
  const savedShToken = process.env.SKILLS_SH_TOKEN
  const savedRuntime = process.env.CREDENTIAL_RUNTIME
  const savedEnvironment = process.env.CREDENTIAL_ENVIRONMENT
  oidcUnavailable = false
  upstreamStatus = 200
  const seenUrls: string[] = []
  const seenAuth: string[] = []

  t.after(() => {
    oidcUnavailable = true
    if (savedToken === undefined) delete process.env.SKILLS_CATALOG_API_TOKEN
    else process.env.SKILLS_CATALOG_API_TOKEN = savedToken
    if (savedShToken === undefined) delete process.env.SKILLS_SH_TOKEN
    else process.env.SKILLS_SH_TOKEN = savedShToken
    if (savedRuntime === undefined) delete process.env.CREDENTIAL_RUNTIME
    else process.env.CREDENTIAL_RUNTIME = savedRuntime
    if (savedEnvironment === undefined) delete process.env.CREDENTIAL_ENVIRONMENT
    else process.env.CREDENTIAL_ENVIRONMENT = savedEnvironment
  })

  t.mock.method(globalThis, 'fetch', async (input: URL | string, options?: RequestInit) => {
    const href = typeof input === 'string' ? input : input.href
    seenUrls.push(href)
    if (href === 'https://identity.internal/token') {
      throw new Error('SECURITY VIOLATION: must never mint Cloudflare/AWS STS JWT for skills.sh')
    }
    seenAuth.push(new Headers(options?.headers).get('authorization') ?? '')
    return Response.json({ data: [] })
  })

  const request = new Request('https://cloudflare.example.test/mikka/api/skills/search?q=postgres')

  // 1. Explicit SKILLS_CATALOG_API_TOKEN succeeds off Vercel (even on Cloudflare runtime).
  process.env.SKILLS_CATALOG_API_TOKEN = 'configured-skills-token'
  delete process.env.SKILLS_SH_TOKEN
  process.env.CREDENTIAL_RUNTIME = 'cloudflare'
  process.env.CREDENTIAL_ENVIRONMENT = 'production'
  const configuredRes = await GET(request)
  assert.equal(configuredRes.status, 200)
  assert.deepEqual(await configuredRes.json(), { data: [], hasMore: false })

  // 2. On Cloudflare without an explicit skills token, fail closed with 503 and ZERO fetches
  //    (never calling https://identity.internal/token and never sending an AWS STS JWT to skills.sh).
  delete process.env.SKILLS_CATALOG_API_TOKEN
  delete process.env.SKILLS_SH_TOKEN
  process.env.CREDENTIAL_RUNTIME = 'cloudflare'
  process.env.CREDENTIAL_ENVIRONMENT = 'production'
  const blockedOnCloudflare = await GET(request)
  assert.equal(blockedOnCloudflare.status, 503)
  assert.deepEqual(await blockedOnCloudflare.json(), { error: 'skills_search_identity_unavailable' })
  assert.equal(seenUrls.some(url => url.includes('identity.internal')), false)
  assert.deepEqual(seenAuth, ['Bearer configured-skills-token'])

  // 3. Invalid query returns canonical Stripe/MikkaErrorContract 400 with param and X-Request-Id.
  const badQuery = await GET(new Request('https://cloudflare.example.test/mikka/api/skills/search?q=a'))
  assert.equal(badQuery.status, 400)
  const badBody = await badQuery.json() as { error: { code: string; param: string; requestId: string } }
  assert.equal(badBody.error.code, 'VALIDATION_ERROR')
  assert.equal(badBody.error.param, 'q')
  assert.equal(badBody.error.requestId, badQuery.headers.get('x-request-id'))
})
