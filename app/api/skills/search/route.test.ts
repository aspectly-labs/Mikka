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

test('skills catalog works off Vercel using SKILLS_CATALOG_API_TOKEN or Cloudflare runtime identity', async t => {
  const savedToken = process.env.SKILLS_CATALOG_API_TOKEN
  const savedRuntime = process.env.CREDENTIAL_RUNTIME
  const savedEnvironment = process.env.CREDENTIAL_ENVIRONMENT
  oidcUnavailable = true
  upstreamStatus = 200
  const seenAuth: string[] = []

  t.after(() => {
    if (savedToken === undefined) delete process.env.SKILLS_CATALOG_API_TOKEN
    else process.env.SKILLS_CATALOG_API_TOKEN = savedToken
    if (savedRuntime === undefined) delete process.env.CREDENTIAL_RUNTIME
    else process.env.CREDENTIAL_RUNTIME = savedRuntime
    if (savedEnvironment === undefined) delete process.env.CREDENTIAL_ENVIRONMENT
    else process.env.CREDENTIAL_ENVIRONMENT = savedEnvironment
  })

  t.mock.method(globalThis, 'fetch', async (input: URL | string, options?: RequestInit) => {
    const href = typeof input === 'string' ? input : input.href
    if (href === 'https://identity.internal/token') {
      return Response.json({ token: 'cfHeader.cfPayload.cfSig' })
    }
    seenAuth.push(new Headers(options?.headers).get('authorization') ?? '')
    return Response.json({ data: [] })
  })

  const request = new Request('https://cloudflare.example.test/mikka/api/skills/search?q=postgres')

  // 1. Explicit SKILLS_CATALOG_API_TOKEN succeeds without Vercel OIDC.
  process.env.SKILLS_CATALOG_API_TOKEN = 'configured-skills-token'
  delete process.env.CREDENTIAL_RUNTIME
  delete process.env.CREDENTIAL_ENVIRONMENT
  const configuredRes = await GET(request)
  assert.equal(configuredRes.status, 200)
  assert.deepEqual(await configuredRes.json(), { data: [], hasMore: false })

  // 2. Cloudflare workload identity succeeds without Vercel OIDC or static token.
  delete process.env.SKILLS_CATALOG_API_TOKEN
  process.env.CREDENTIAL_RUNTIME = 'cloudflare'
  process.env.CREDENTIAL_ENVIRONMENT = 'production'
  const cloudflareRes = await GET(request)
  assert.equal(cloudflareRes.status, 200)
  assert.deepEqual(await cloudflareRes.json(), { data: [], hasMore: false })

  assert.deepEqual(seenAuth, ['Bearer configured-skills-token', 'Bearer cfHeader.cfPayload.cfSig'])

  // 3. Invalid query returns canonical Stripe/MikkaErrorContract 400 with param and X-Request-Id.
  const badQuery = await GET(new Request('https://cloudflare.example.test/mikka/api/skills/search?q=a'))
  assert.equal(badQuery.status, 400)
  const badBody = await badQuery.json() as { error: { code: string; param: string; requestId: string } }
  assert.equal(badBody.error.code, 'VALIDATION_ERROR')
  assert.equal(badBody.error.param, 'q')
  assert.equal(badBody.error.requestId, badQuery.headers.get('x-request-id'))
})
