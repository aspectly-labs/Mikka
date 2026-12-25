import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { ActionFailureError } from '@/lib/action-error'
import { CloudServiceError } from '@/lib/cloud-services/errors'
import { CLOUD_HEADERS } from '@/lib/cloud-services/http'
import type { ConnectionModelEntry } from '@/lib/connection-models'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { isMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'

const ORIGIN = 'https://self.example'
const EVIL_ORIGIN = 'https://evil.example'
const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const CONN_1 = '55555555-5555-4555-8555-555555555555'
const CONN_2 = '66666666-6666-4666-8666-666666666666'
const CAP_1 = '77777777-7777-4777-8777-777777777777'
const VALID_STATE = 'a'.repeat(43)
const VALID_TEAM_KEY = `mkc_${'k'.repeat(43)}`
const SECRET_CANARY = ['synthetic', 'oauth', 'secret', 'canary', '9911'].join('_')

type TestUser = {
  id: string
  name: string
  email: string
  image: string | null
  [tokenWorkspace]?: string
  [enterprisePrincipal]?: EnterprisePrincipal
}

type TestSession = {
  user: TestUser
  session: { id: string }
  tokenId?: string
  tokenWorkspaceId?: string
}

const savedEnv = {
  MIKKA_EDITION: process.env.MIKKA_EDITION,
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  MIKKA_BASE_PATH: process.env.MIKKA_BASE_PATH,
}

let apiSession: TestSession | null = null
let serverSession: { user: { id: string }; session: { id: string } } | null = null
let serverSessionThrows: Error | null = null

let cloudStatusCalls = 0
let cloudConnectCalls = 0
let cloudDisconnectCalls = 0
let cloudCallbackCalls = 0
let cloudStatusHandler: (request: Request) => Promise<Response> = async () => Response.json(makeCloudView(), { headers: CLOUD_HEADERS })
let cloudConnectHandler: (request: Request) => Promise<Response> = async () => Response.json(makeCloudView(), { headers: CLOUD_HEADERS })
let cloudDisconnectHandler: (request: Request) => Promise<Response> = async () => Response.json(makeCloudView(), { headers: CLOUD_HEADERS })
let cloudCallbackHandler: (request: Request) => Promise<Response> = async () =>
  new Response(null, { status: 303, headers: { ...CLOUD_HEADERS, Location: `${ORIGIN}/mikka/settings?section=account` } })

let connectionModelsCalls = 0
let setConnectionModelsCalls = 0
let lastSetModelsUpdates: Record<string, boolean> | null = null
let connectionModelsHandler: (user: unknown, id: string) => Promise<ConnectionModelEntry[]> = async () => [
  { id: 'gpt-5', known: true, enabled: true },
]
let setConnectionModelsHandler: (user: unknown, id: string, updates: Record<string, boolean>) => Promise<ConnectionModelEntry[]> = async (_u, _id, updates) =>
  Object.entries(updates).map(([id, enabled]) => ({ id, known: true, enabled }))

let captureOutsideTokenResult = false
let captureOutsideTokenThrows: Error | null = null
let readCaptureCalls = 0
let readCaptureResult: {
  id: string
  kind: 'image' | 'video'
  contentType: string
  title: string
  size: number
  durationMs: number | null
  source: 'local' | 'cloud_computer'
  createdAt: string
  bytes: Uint8Array<ArrayBuffer>
} | null = null
let readCaptureThrows: Error | null = null

function makeCloudView(extra: Record<string, unknown> = {}) {
  return {
    registered: true,
    serverId: '88888888-8888-4888-8888-888888888888',
    serviceUrl: 'https://app.aspectlylabs.com/mikka/cloud',
    administrator: true,
    pushContent: 'full' as const,
    team: { connected: true, scopes: ['github', 'models'] },
    personal: { connected: false, revoked: false, scopes: [] },
    ...extra,
  }
}

function makeHumanSession(userId = 'user-1', sessionId = 'sess-1'): TestSession {
  const user: TestUser = { id: userId, name: 'Owner', email: 'owner@self.example', image: null }
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'session', sessionId } satisfies EnterprisePrincipal,
    configurable: true,
  })
  return { user, session: { id: sessionId } }
}

function makePatSession(workspaceId = WS_A, userId = 'user-1', tokenId = 'pat-1'): TestSession {
  const user: TestUser = { id: userId, name: 'Owner', email: 'owner@self.example', image: null }
  Object.defineProperty(user, tokenWorkspace, { value: workspaceId, configurable: true })
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'pat', tokenId, workspaceId } satisfies EnterprisePrincipal,
    configurable: true,
  })
  return { user, session: { id: `pat:${tokenId}` }, tokenId, tokenWorkspaceId: workspaceId }
}

function makeReq(
  path: string,
  options: {
    method?: string
    body?: unknown
    rawBody?: string
    headers?: Record<string, string>
    origin?: string | null
    cookie?: string | null
    contentType?: string | null
  } = {},
): Request {
  const method = options.method ?? 'GET'
  const hasBody = options.body !== undefined || options.rawBody !== undefined
  const headers: Record<string, string> = {
    ...(options.cookie === null ? {} : { cookie: options.cookie ?? 'better-auth.session_token=synthetic-session' }),
    ...(options.origin === null ? {} : { origin: options.origin ?? ORIGIN }),
    ...(options.contentType === null
      ? {}
      : options.contentType
        ? { 'content-type': options.contentType }
        : hasBody
          ? { 'content-type': 'application/json' }
          : {}),
    ...options.headers,
  }
  const body = options.rawBody !== undefined
    ? options.rawBody
    : options.body !== undefined
      ? JSON.stringify(options.body)
      : undefined
  return new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body }) })
}

function assertStripeHeaders(res: Response, expectedRequestId?: string, expectedIdempotencyKey?: string | null) {
  const reqId = res.headers.get(REQUEST_ID_HEADER)
  assert.ok(reqId && reqId.length > 0, 'X-Request-Id must be set')
  if (expectedRequestId) {
    assert.equal(reqId, expectedRequestId)
  } else {
    assert.match(reqId, /^req_[0-9a-f-]{36}$/i)
  }
  assert.equal(res.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(res.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  if (expectedIdempotencyKey !== undefined) {
    assert.equal(res.headers.get(IDEMPOTENCY_KEY_HEADER), expectedIdempotencyKey)
  }
}

async function assertRouteError(
  res: Response,
  expectedStatus: number,
  expectedCode: string,
  options: { param?: string; forbidden?: string; fromDefineRoute?: boolean } = {},
) {
  assert.equal(res.status, expectedStatus)
  assertStripeHeaders(res)
  if (!options.fromDefineRoute) {
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  }
  const text = await res.text()
  if (options.forbidden) {
    assert.equal(text.includes(options.forbidden), false, 'error response must never leak secret')
  }
  const parsed = JSON.parse(text) as { error: MikkaErrorContract }
  assert.equal(isMikkaErrorContract(parsed.error), true)
  assert.equal(parsed.error.code, expectedCode)
  assert.equal(parsed.error.httpStatus, expectedStatus)
  if (parsed.error.requestId !== undefined) {
    assert.equal(parsed.error.requestId, res.headers.get(REQUEST_ID_HEADER))
  }
  if (options.param) {
    assert.equal(parsed.error.param, options.param)
  }
}

async function assertAttachedContractError(
  res: Response,
  expectedStatus: number,
  expectedLegacyError: string,
  options: { forbidden?: string } = {},
) {
  assert.equal(res.status, expectedStatus)
  assertStripeHeaders(res)
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  const text = await res.text()
  if (options.forbidden) {
    assert.equal(text.includes(options.forbidden), false, 'error response must never leak secret')
  }
  const parsed = JSON.parse(text) as { error: string; errorContract: MikkaErrorContract }
  assert.equal(parsed.error, expectedLegacyError)
  assert.equal(isMikkaErrorContract(parsed.errorContract), true)
  if (parsed.errorContract.requestId !== undefined) {
    assert.equal(parsed.errorContract.requestId, res.headers.get(REQUEST_ID_HEADER))
  }
}

let cloudStatusRoute: typeof import('../app/api/cloud/status/route')
let cloudConnectRoute: typeof import('../app/api/cloud/connect/route')
let cloudDisconnectRoute: typeof import('../app/api/cloud/disconnect/route')
let cloudCallbackRoute: typeof import('../app/api/cloud/callback/route')
let connectionModelsRoute: typeof import('../app/api/connections/[id]/models/route')
let captureRoute: typeof import('../app/api/captures/[captureId]/route')

before(async () => {
  mock.module('@/lib/fresh-session', {
    namedExports: {
      freshSessionRoute: <T>(handler: T) => handler,
      withFreshSession: <T>(fn: () => T) => fn(),
    },
  })
  mock.module('@/lib/request-log', {
    namedExports: {
      withRequestLog: (_route: string, handler: unknown) => handler,
      noteLogUser: () => {},
      currentRequestId: () => undefined,
    },
  })
  mock.module('@/lib/api-auth', {
    namedExports: {
      auth: { api: { getSession: async () => apiSession } },
    },
  })
  mock.module('@/lib/server-admin', {
    namedExports: {
      isServerAdmin: () => true,
      readServerSession: async () => {
        if (serverSessionThrows) throw serverSessionThrows
        return serverSession
      },
    },
  })
  mock.module('@/lib/cloud-services/routes', {
    namedExports: {
      cloudRoutes: {
        status: async (request: Request) => {
          cloudStatusCalls++
          return cloudStatusHandler(request)
        },
        connect: async (request: Request) => {
          cloudConnectCalls++
          return cloudConnectHandler(request)
        },
        disconnect: async (request: Request) => {
          cloudDisconnectCalls++
          return cloudDisconnectHandler(request)
        },
        callback: async (request: Request) => {
          cloudCallbackCalls++
          return cloudCallbackHandler(request)
        },
      },
    },
  })
  mock.module('@/lib/connection-models', {
    namedExports: {
      connectionModels: async (user: unknown, id: string) => {
        connectionModelsCalls++
        return connectionModelsHandler(user, id)
      },
      setConnectionModels: async (user: unknown, id: string, updates: Record<string, boolean>) => {
        setConnectionModelsCalls++
        lastSetModelsUpdates = updates
        return setConnectionModelsHandler(user, id, updates)
      },
    },
  })
  mock.module('@/lib/tokens/scope', {
    namedExports: {
      captureOutsideToken: async () => {
        if (captureOutsideTokenThrows) throw captureOutsideTokenThrows
        return captureOutsideTokenResult
      },
    },
  })
  mock.module('@/lib/captures/store', {
    namedExports: {
      readCapture: async () => {
        readCaptureCalls++
        if (readCaptureThrows) throw readCaptureThrows
        return readCaptureResult
      },
    },
  })

  ;[
    cloudStatusRoute,
    cloudConnectRoute,
    cloudDisconnectRoute,
    cloudCallbackRoute,
    connectionModelsRoute,
    captureRoute,
  ] = await Promise.all([
    import('../app/api/cloud/status/route'),
    import('../app/api/cloud/connect/route'),
    import('../app/api/cloud/disconnect/route'),
    import('../app/api/cloud/callback/route'),
    import('../app/api/connections/[id]/models/route'),
    import('../app/api/captures/[captureId]/route'),
  ])
})

after(() => {
  if (savedEnv.MIKKA_EDITION === undefined) delete process.env.MIKKA_EDITION
  else process.env.MIKKA_EDITION = savedEnv.MIKKA_EDITION
  if (savedEnv.BETTER_AUTH_URL === undefined) delete process.env.BETTER_AUTH_URL
  else process.env.BETTER_AUTH_URL = savedEnv.BETTER_AUTH_URL
  if (savedEnv.MIKKA_BASE_PATH === undefined) delete process.env.MIKKA_BASE_PATH
  else process.env.MIKKA_BASE_PATH = savedEnv.MIKKA_BASE_PATH
})

beforeEach(() => {
  process.env.MIKKA_EDITION = 'community'
  process.env.BETTER_AUTH_URL = ORIGIN
  process.env.MIKKA_BASE_PATH = '/mikka'

  apiSession = makeHumanSession()
  serverSession = { user: { id: 'user-1' }, session: { id: 'sess-1' } }
  serverSessionThrows = null

  cloudStatusCalls = 0
  cloudConnectCalls = 0
  cloudDisconnectCalls = 0
  cloudCallbackCalls = 0
  cloudStatusHandler = async () => Response.json(makeCloudView(), { headers: CLOUD_HEADERS })
  cloudConnectHandler = async () => Response.json(makeCloudView(), { headers: CLOUD_HEADERS })
  cloudDisconnectHandler = async () => Response.json(makeCloudView({ personal: { connected: false, revoked: false, scopes: [] } }), { headers: CLOUD_HEADERS })
  cloudCallbackHandler = async () =>
    new Response(null, { status: 303, headers: { ...CLOUD_HEADERS, Location: `${ORIGIN}/mikka/settings?section=account` } })

  connectionModelsCalls = 0
  setConnectionModelsCalls = 0
  lastSetModelsUpdates = null
  connectionModelsHandler = async () => [{ id: 'gpt-5', known: true, enabled: true }]
  setConnectionModelsHandler = async (_u, _id, updates) =>
    Object.entries(updates).map(([id, enabled]) => ({ id, known: true, enabled }))

  captureOutsideTokenResult = false
  captureOutsideTokenThrows = null
  readCaptureCalls = 0
  readCaptureThrows = null
  readCaptureResult = {
    id: CAP_1,
    kind: 'image',
    contentType: 'image/png',
    title: 'Screenshot',
    size: 8,
    durationMs: null,
    source: 'local',
    createdAt: '2026-12-25T00:00:00.000Z',
    bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  }
})

// ---------------------------------------------------------------------------
// 1. GET /api/cloud/status
// ---------------------------------------------------------------------------
test('GET /api/cloud/status enforces edition/PAT/CSRF/query guards, strips secrets, and propagates Stripe headers', async () => {
  // Valid response echoes X-Request-Id, strips accidental secrets, and sets security headers.
  cloudStatusHandler = async () =>
    Response.json(makeCloudView({ serverSecret: SECRET_CANARY, accessToken: SECRET_CANARY }), { headers: CLOUD_HEADERS })
  const ok = await cloudStatusRoute.GET(makeReq('/api/cloud/status', {
    headers: { [REQUEST_ID_HEADER]: 'client-req-status-1' },
  }))
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'client-req-status-1')
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  const okText = await ok.text()
  assert.equal(okText.includes(SECRET_CANARY), false)
  assert.deepEqual(JSON.parse(okText), makeCloudView())

  // Invalid X-Request-Id header is sanitized to generated req_<uuid>.
  const badReqId = await cloudStatusRoute.GET(makeReq('/api/cloud/status', {
    headers: { [REQUEST_ID_HEADER]: 'bad header with spaces!!' },
  }))
  assert.equal(badReqId.status, 200)
  assertStripeHeaders(badReqId)

  // Cloud edition fails closed with 403 before hitting cloudRoutes.status.
  const callsBefore = cloudStatusCalls
  process.env.MIKKA_EDITION = 'cloud'
  await assertAttachedContractError(await cloudStatusRoute.GET(makeReq('/api/cloud/status')), 403, 'cloud_access_denied')
  assert.equal(cloudStatusCalls, callsBefore)
  process.env.MIKKA_EDITION = 'community'

  // PAT bearer fails closed with 403 even alongside browser cookie.
  await assertAttachedContractError(
    await cloudStatusRoute.GET(makeReq('/api/cloud/status', {
      headers: { authorization: `Bearer mkp_${'a'.repeat(43)}` },
    })),
    403,
    'cloud_access_denied',
  )
  assert.equal(cloudStatusCalls, callsBefore)

  // Cross-site fetch fails closed with 403.
  await assertAttachedContractError(
    await cloudStatusRoute.GET(makeReq('/api/cloud/status', {
      headers: { 'sec-fetch-site': 'cross-site' },
    })),
    403,
    'cloud_access_denied',
  )

  // Unexpected query param returns 400 VALIDATION_ERROR.
  await assertRouteError(await cloudStatusRoute.GET(makeReq('/api/cloud/status?extra=1')), 400, 'VALIDATION_ERROR', { param: 'extra' })

  // Upstream 401 authRequired is enriched with MikkaErrorContract.
  cloudStatusHandler = async () => Response.json({ error: 'authRequired' }, { status: 401, headers: CLOUD_HEADERS })
  await assertAttachedContractError(await cloudStatusRoute.GET(makeReq('/api/cloud/status')), 401, 'authRequired')

  // Unexpected throw becomes 500 INTERNAL_ERROR without leaking secrets or stack.
  cloudStatusHandler = async () => {
    throw new Error(`db failure ${SECRET_CANARY}`)
  }
  await assertRouteError(await cloudStatusRoute.GET(makeReq('/api/cloud/status')), 500, 'INTERNAL_ERROR', { forbidden: SECRET_CANARY })
})

// ---------------------------------------------------------------------------
// 2. POST /api/cloud/connect
// ---------------------------------------------------------------------------
test('POST /api/cloud/connect enforces auth, edition, PAT, CSRF, Zod schemas, 413 cap, redirect safety, and zero secret leak', async () => {
  // Cloud edition fails closed 403 before session/body checks.
  process.env.MIKKA_EDITION = 'cloud'
  await assertAttachedContractError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect', { method: 'POST', rawBody: '{not json' })),
    403,
    'cloud_access_denied',
  )
  assert.equal(cloudConnectCalls, 0)
  process.env.MIKKA_EDITION = 'community'

  // PAT bearer fails closed 403 even with ambient cookie.
  await assertAttachedContractError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
      method: 'POST',
      headers: { authorization: `Bearer mkp_${'b'.repeat(43)}` },
      body: { action: 'bind', scopes: ['github'] },
    })),
    403,
    'cloud_access_denied',
  )

  // Unauthenticated caller gets 401 before body validation.
  serverSession = null
  await assertAttachedContractError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect', { method: 'POST', rawBody: '{invalid' })),
    401,
    'authRequired',
  )
  serverSession = { user: { id: 'user-1' }, session: { id: 'sess-1' } }

  // Session lookup exception fails closed 500 without leaking cause.
  serverSessionThrows = new Error(`session store ${SECRET_CANARY}`)
  await assertRouteError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect', { method: 'POST', body: { action: 'bind', scopes: ['github'] } })),
    500,
    'INTERNAL_ERROR',
    { forbidden: SECRET_CANARY },
  )
  serverSessionThrows = null

  // CSRF: missing Origin, foreign Origin, cross-site, same-site, non-JSON content-type -> 403.
  const csrfCases = [
    makeReq('/api/cloud/connect', { method: 'POST', origin: null, body: { action: 'bind', scopes: ['github'] } }),
    makeReq('/api/cloud/connect', { method: 'POST', origin: EVIL_ORIGIN, body: { action: 'bind', scopes: ['github'] } }),
    makeReq('/api/cloud/connect', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { action: 'bind', scopes: ['github'] } }),
    makeReq('/api/cloud/connect', { method: 'POST', headers: { 'sec-fetch-site': 'same-site' }, body: { action: 'bind', scopes: ['github'] } }),
    makeReq('/api/cloud/connect', { method: 'POST', contentType: 'text/plain', rawBody: JSON.stringify({ action: 'bind', scopes: ['github'] }) }),
  ]
  for (const req of csrfCases) {
    await assertAttachedContractError(await cloudConnectRoute.POST(req), 403, 'cloud_access_denied')
  }
  assert.equal(cloudConnectCalls, 0)

  // Unexpected query param -> 400 VALIDATION_ERROR.
  await assertRouteError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect?foo=bar', { method: 'POST', body: { action: 'bind', scopes: ['github'] } })),
    400,
    'VALIDATION_ERROR',
    { param: 'foo' },
  )

  // Oversized body (> 4096 bytes) -> 413 MESSAGE_TOO_LONG.
  await assertRouteError(
    await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
      method: 'POST',
      body: { action: 'register', name: 'x'.repeat(5000) },
    })),
    413,
    'MESSAGE_TOO_LONG',
    { param: 'body', fromDefineRoute: true },
  )

  // Strict Zod body validation cases — never echoes secret key!
  const invalidPayloads: Array<{ body?: unknown; rawBody?: string; param?: string; forbidden?: string }> = [
    { rawBody: '', param: 'body' },
    { rawBody: '{malformed', param: 'body' },
    { body: { action: 'unknown' } },
    { body: { action: 'bind', scopes: [] }, param: 'scopes' },
    { body: { action: 'bind', scopes: ['computer'] } },
    { body: { action: 'bind', scopes: ['github', 'github'] }, param: 'scopes' },
    { body: { action: 'bind', scopes: ['github'], extra: true } },
    { body: { action: 'register', name: '   ' }, param: 'name' },
    { body: { action: 'register', name: 'a'.repeat(101) }, param: 'name' },
    { body: { action: 'key', key: `mkc_invalid_${SECRET_CANARY}` }, param: 'key', forbidden: SECRET_CANARY },
    { body: { action: 'push-content', value: 'invalid' }, param: 'value' },
  ]
  for (const item of invalidPayloads) {
    await assertRouteError(
      await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
        method: 'POST',
        ...(item.rawBody !== undefined ? { rawBody: item.rawBody } : { body: item.body }),
      })),
      400,
      'VALIDATION_ERROR',
      { param: item.param, forbidden: item.forbidden },
    )
  }
  assert.equal(cloudConnectCalls, 0)

  // Valid `bind` action strips extra secret fields and returns { url }.
  cloudConnectHandler = async () =>
    Response.json({ url: 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=abc', verifier: SECRET_CANARY }, { headers: CLOUD_HEADERS })
  const bindRes = await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
    method: 'POST',
    headers: { [REQUEST_ID_HEADER]: 'req-bind-1' },
    body: { action: 'bind', scopes: ['github', 'models'] },
  }))
  assert.equal(bindRes.status, 200)
  assertStripeHeaders(bindRes, 'req-bind-1')
  const bindText = await bindRes.text()
  assert.equal(bindText.includes(SECRET_CANARY), false)
  assert.deepEqual(JSON.parse(bindText), { url: 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=abc' })

  // Valid `key`, `register`, and `push-content` actions succeed with sanitized CloudConnectionView.
  cloudConnectHandler = async () => Response.json(makeCloudView({ serverSecret: SECRET_CANARY }), { headers: CLOUD_HEADERS })
  for (const validBody of [
    { action: 'register', name: 'Self Hosted' },
    { action: 'key', key: VALID_TEAM_KEY },
    { action: 'push-content', value: 'reminder' },
  ]) {
    const res = await cloudConnectRoute.POST(makeReq('/api/cloud/connect', { method: 'POST', body: validBody }))
    assert.equal(res.status, 200)
    assertStripeHeaders(res)
    const txt = await res.text()
    assert.equal(txt.includes(SECRET_CANARY), false)
    assert.equal(txt.includes(VALID_TEAM_KEY), false)
    assert.deepEqual(JSON.parse(txt), makeCloudView())
  }

  // Preserves 302 redirect + Set-Cookie if upstream returns OAuth redirect, blocks javascript: redirect.
  cloudConnectHandler = async () =>
    new Response(null, {
      status: 302,
      headers: {
        Location: 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=xyz',
        'Set-Cookie': 'mikka_oauth=1; HttpOnly; Path=/',
      },
    })
  const redirectRes = await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
    method: 'POST',
    body: { action: 'bind', scopes: ['github'] },
  }))
  assert.equal(redirectRes.status, 302)
  assert.equal(redirectRes.headers.get('location'), 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=xyz')
  assert.match(redirectRes.headers.get('set-cookie') ?? '', /mikka_oauth=1/)
  assertStripeHeaders(redirectRes)

  // Rejects untrusted authorize URLs (foreign host, wrong path, unpinned loopback, #hash) for BOTH JSON { url } and 302 Location!
  const untrustedAuthorizeUrls = [
    `${EVIL_ORIGIN}/oauth/authorize?state=xyz`,
    'https://app.aspectlylabs.com/mikka/cloud/other?state=xyz',
    'http://127.0.0.1:9999/mikka/cloud/oauth/authorize?state=xyz',
    'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=xyz#frag',
    'javascript:alert(1)',
  ]
  for (const badUrl of untrustedAuthorizeUrls) {
    cloudConnectHandler = async () => Response.json({ url: badUrl }, { headers: CLOUD_HEADERS })
    await assertRouteError(
      await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
        method: 'POST',
        body: { action: 'bind', scopes: ['github'] },
      })),
      500,
      'INTERNAL_ERROR',
    )

    cloudConnectHandler = async () => new Response(null, { status: 302, headers: { Location: badUrl } })
    await assertRouteError(
      await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
        method: 'POST',
        body: { action: 'bind', scopes: ['github'] },
      })),
      500,
      'INTERNAL_ERROR',
    )
  }
})

test('POST /api/cloud/connect stays 100% stateless and does not falsely echo Idempotency-Key on non-idempotent OAuth-state-minting writes', async () => {
  let callNumber = 0
  cloudConnectHandler = async () => {
    callNumber++
    return Response.json({ url: `https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=st_${callNumber}` }, { headers: CLOUD_HEADERS })
  }

  const idemKey = `connect-idem-${Date.now()}`
  const first = await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
    body: { action: 'bind', scopes: ['github'] },
  }))
  assert.equal(first.status, 200)
  // Incoming Idempotency-Key header is accepted cleanly, but never echoed as a false replay guarantee.
  assertStripeHeaders(first, undefined, null)
  assert.deepEqual(await first.json(), { url: 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=st_1' })

  const second = await cloudConnectRoute.POST(makeReq('/api/cloud/connect', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
    body: { action: 'bind', scopes: ['github'] },
  }))
  assert.equal(second.status, 200)
  assertStripeHeaders(second, undefined, null)
  assert.deepEqual(await second.json(), { url: 'https://app.aspectlylabs.com/mikka/cloud/oauth/authorize?state=st_2' })
  assert.equal(cloudConnectCalls, 2)
})

// ---------------------------------------------------------------------------
// 3. POST /api/cloud/disconnect
// ---------------------------------------------------------------------------
test('POST /api/cloud/disconnect enforces auth/CSRF/Zod/413 guards and stateless Postgres-idempotent Idempotency-Key validation & echo', async () => {
  process.env.MIKKA_EDITION = 'cloud'
  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', body: { action: 'personal' } })),
    403,
    'cloud_access_denied',
  )
  process.env.MIKKA_EDITION = 'community'

  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', {
      method: 'POST',
      headers: { authorization: `Bearer mkp_${'c'.repeat(43)}` },
      body: { action: 'personal' },
    })),
    403,
    'cloud_access_denied',
  )

  serverSession = null
  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', body: { action: 'personal' } })),
    401,
    'authRequired',
  )
  serverSession = { user: { id: 'user-1' }, session: { id: 'sess-1' } }

  // CSRF checks
  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', origin: EVIL_ORIGIN, body: { action: 'personal' } })),
    403,
    'cloud_access_denied',
  )
  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', headers: { 'sec-fetch-site': 'same-site' }, body: { action: 'personal' } })),
    403,
    'cloud_access_denied',
  )

  // Invalid Idempotency-Key, payloads, unexpected query, and 413
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', {
      method: 'POST',
      headers: { [IDEMPOTENCY_KEY_HEADER]: '   ' },
      body: { action: 'personal' },
    })),
    400,
    'VALIDATION_ERROR',
    { param: IDEMPOTENCY_KEY_HEADER, fromDefineRoute: true },
  )
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect?extra=1', { method: 'POST', body: { action: 'personal' } })),
    400,
    'VALIDATION_ERROR',
    { param: 'extra' },
  )
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', body: { action: 'invalid' } })),
    400,
    'VALIDATION_ERROR',
  )
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', body: { action: 'personal', extra: 1 } })),
    400,
    'VALIDATION_ERROR',
  )
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', rawBody: 'x'.repeat(5000) })),
    413,
    'MESSAGE_TOO_LONG',
    { param: 'body', fromDefineRoute: true },
  )
  assert.equal(cloudDisconnectCalls, 0)

  // Valid actions + secret stripping + stateless naturally idempotent retries (echoes Idempotency-Key without volatile RAM cache).
  cloudDisconnectHandler = async () =>
    Response.json(makeCloudView({ serverSecret: SECRET_CANARY }), { headers: CLOUD_HEADERS })
  const idemKey = `disconnect-idem-${Date.now()}`
  const first = await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
    body: { action: 'personal' },
  }))
  assert.equal(first.status, 200)
  assertStripeHeaders(first, undefined, idemKey)
  const firstText = await first.text()
  assert.equal(firstText.includes(SECRET_CANARY), false)
  assert.equal(cloudDisconnectCalls, 1)

  const retry = await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', {
    method: 'POST',
    headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
    body: { action: 'personal' },
  }))
  assert.equal(retry.status, 200)
  assertStripeHeaders(retry, undefined, idemKey)
  assert.deepEqual(await retry.json(), JSON.parse(firstText))
  // Executes live against Postgres (never short-circuits a re-connected binding or revoked session via RAM).
  assert.equal(cloudDisconnectCalls, 2)

  // Revoked session on retry with the same Idempotency-Key fails closed 401.
  serverSession = null
  await assertAttachedContractError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', {
      method: 'POST',
      headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
      body: { action: 'personal' },
    })),
    401,
    'authRequired',
  )
  serverSession = { user: { id: 'user-1' }, session: { id: 'sess-1' } }

  // Unexpected throw -> 500 INTERNAL_ERROR without leaking secrets.
  cloudDisconnectHandler = async () => {
    throw new Error(`disconnect boom ${SECRET_CANARY}`)
  }
  await assertRouteError(
    await cloudDisconnectRoute.POST(makeReq('/api/cloud/disconnect', { method: 'POST', body: { action: 'key' } })),
    500,
    'INTERNAL_ERROR',
    { forbidden: SECRET_CANARY },
  )
})

// ---------------------------------------------------------------------------
// 4. GET /api/cloud/callback
// ---------------------------------------------------------------------------
test('GET /api/cloud/callback preserves 303/302 redirects & cookies, allows cross-site OAuth nav, validates query, and blocks open redirects', async () => {
  // Valid cross-site OAuth callback preserves 303 redirect, Location, Set-Cookie, and attaches Stripe headers.
  cloudCallbackHandler = async () =>
    new Response(null, {
      status: 303,
      headers: {
        ...CLOUD_HEADERS,
        Location: `${ORIGIN}/mikka/settings?section=account`,
        'Set-Cookie': 'mikka_cloud_bound=1; HttpOnly; SameSite=Lax; Path=/',
      },
    })
  const ok = await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=valid_oauth_code_123`, {
    origin: null,
    headers: { 'sec-fetch-site': 'cross-site', [REQUEST_ID_HEADER]: 'req-cb-1' },
  }))
  assert.equal(ok.status, 303)
  assert.equal(ok.headers.get('location'), `${ORIGIN}/mikka/settings?section=account`)
  assert.match(ok.headers.get('set-cookie') ?? '', /mikka_cloud_bound=1/)
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assertStripeHeaders(ok, 'req-cb-1')
  assert.equal(cloudCallbackCalls, 1)

  // Cloud edition & PAT bearer fail closed 403.
  process.env.MIKKA_EDITION = 'cloud'
  await assertAttachedContractError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=abc`)),
    403,
    'cloud_access_denied',
  )
  process.env.MIKKA_EDITION = 'community'

  await assertAttachedContractError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=abc`, {
      headers: { authorization: `Bearer mkp_${'d'.repeat(43)}` },
    })),
    403,
    'cloud_access_denied',
  )

  // Unauthenticated caller gets 401 even when state is short/invalid (auth before validation).
  serverSession = null
  await assertAttachedContractError(
    await cloudCallbackRoute.GET(makeReq('/api/cloud/callback?state=x&code=y')),
    401,
    'authRequired',
  )
  serverSession = { user: { id: 'user-1' }, session: { id: 'sess-1' } }

  // Strict OAuth query parameter validation — never echoes code or state!
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=ok&evil=1`)),
    400,
    'VALIDATION_ERROR',
    { param: 'evil' },
  )
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${SECRET_CANARY}&code=ok`)),
    400,
    'VALIDATION_ERROR',
    { param: 'state', forbidden: SECRET_CANARY },
  )
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&state=${VALID_STATE}&code=ok`)),
    400,
    'VALIDATION_ERROR',
    { param: 'state' },
  )
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}`)),
    400,
    'VALIDATION_ERROR',
    { param: 'code' },
  )
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=${encodeURIComponent(`${SECRET_CANARY}\x00`)}`)),
    400,
    'VALIDATION_ERROR',
    { param: 'code', forbidden: SECRET_CANARY },
  )
  assert.equal(cloudCallbackCalls, 1)

  // Explicit OAuth error callback returns 403 cloud_access_denied without echoing error_description.
  cloudCallbackHandler = async () => Response.json({ error: 'cloud_access_denied' }, { status: 403, headers: CLOUD_HEADERS })
  await assertAttachedContractError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?error=access_denied&error_description=${encodeURIComponent(SECRET_CANARY)}`)),
    403,
    'cloud_access_denied',
    { forbidden: SECRET_CANARY },
  )

  // Open redirect protection: foreign host, #hash, path outside basePath, missing BETTER_AUTH_URL, and production loopback http all fail closed 500.
  for (const badLocation of [
    `${EVIL_ORIGIN}/phish`,
    `${ORIGIN}/mikka/settings?section=account#evil`,
    `${ORIGIN}/outside-base-path`,
    'javascript:alert(1)',
  ]) {
    cloudCallbackHandler = async () =>
      new Response(null, { status: 303, headers: { Location: badLocation } })
    await assertRouteError(
      await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=valid_code`)),
      500,
      'INTERNAL_ERROR',
    )
  }

  // Missing/invalid BETTER_AUTH_URL must fail closed (never fail open to arbitrary https redirects).
  const prevAuthUrl = process.env.BETTER_AUTH_URL
  delete process.env.BETTER_AUTH_URL
  try {
    cloudCallbackHandler = async () =>
      new Response(null, { status: 303, headers: { Location: `${EVIL_ORIGIN}/mikka/settings?section=account` } })
    await assertRouteError(
      await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=valid_code`)),
      500,
      'INTERNAL_ERROR',
    )
  } finally {
    process.env.BETTER_AUTH_URL = prevAuthUrl
  }

  // Production environment refuses http:// loopback redirects fail-closed.
  const prevNodeEnv = process.env.NODE_ENV
  process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000'
  process.env.NODE_ENV = 'production'
  try {
    cloudCallbackHandler = async () =>
      new Response(null, { status: 303, headers: { Location: 'http://127.0.0.1:3000/mikka/settings?section=account' } })
    await assertRouteError(
      await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=valid_code`)),
      500,
      'INTERNAL_ERROR',
    )
  } finally {
    process.env.BETTER_AUTH_URL = prevAuthUrl
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }

  // Unexpected throw -> 500 INTERNAL_ERROR without leaking secrets.
  cloudCallbackHandler = async () => {
    throw new CloudServiceError('cloud_unavailable', 'network', new Error(SECRET_CANARY))
  }
  await assertRouteError(
    await cloudCallbackRoute.GET(makeReq(`/api/cloud/callback?state=${VALID_STATE}&code=valid_code`)),
    500,
    'INTERNAL_ERROR',
    { forbidden: SECRET_CANARY },
  )
})

// ---------------------------------------------------------------------------
// 5. GET & PATCH /api/connections/[id]/models
// ---------------------------------------------------------------------------
test('GET & PATCH /api/connections/[id]/models enforce auth, CSRF, PAT scope, Zod/prototype guards, 413/415, and genuine Idempotency-Key', async () => {
  const connCtx = { params: Promise.resolve({ id: CONN_1 }) }

  // GET unauthenticated -> 401
  apiSession = null
  await assertAttachedContractError(
    await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models`), connCtx),
    401,
    'authRequired',
  )
  apiSession = makeHumanSession()

  // GET cross-site -> 403, unexpected query -> 400, invalid UUID -> 400
  await assertAttachedContractError(
    await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models`, { headers: { 'sec-fetch-site': 'cross-site' } }), connCtx),
    403,
    'originNotAllowed',
  )
  await assertRouteError(
    await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models?bad=1`), connCtx),
    400,
    'VALIDATION_ERROR',
    { param: 'bad' },
  )
  await assertRouteError(
    await connectionModelsRoute.GET(makeReq('/api/connections/not-a-uuid/models'), { params: Promise.resolve({ id: 'not-a-uuid' }) }),
    400,
    'VALIDATION_ERROR',
    { param: 'id' },
  )
  assert.equal(connectionModelsCalls, 0)

  // GET success strips extra fields & propagates X-Request-Id
  connectionModelsHandler = async () => [
    { id: 'gpt-5', known: true, enabled: true, secret: SECRET_CANARY } as unknown as ConnectionModelEntry,
  ]
  const getOk = await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models`, {
    headers: { [REQUEST_ID_HEADER]: 'req-models-get-1' },
  }), connCtx)
  assert.equal(getOk.status, 200)
  assert.equal(connectionModelsCalls, 1)
  assertStripeHeaders(getOk, 'req-models-get-1')
  const getOkText = await getOk.text()
  assert.equal(getOkText.includes(SECRET_CANARY), false)
  assert.deepEqual(JSON.parse(getOkText), { models: [{ id: 'gpt-5', known: true, enabled: true }] })

  // GET ActionFailureError -> 404, unexpected error -> 503 (zero secret leak)
  connectionModelsHandler = async () => { throw new ActionFailureError('executionAccountUnavailable') }
  await assertAttachedContractError(
    await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models`), connCtx),
    404,
    'executionAccountUnavailable',
  )
  connectionModelsHandler = async () => { throw new Error(`db ${SECRET_CANARY}`) }
  await assertAttachedContractError(
    await connectionModelsRoute.GET(makeReq(`/api/connections/${CONN_1}/models`), connCtx),
    503,
    'connectionModelsUnavailable',
    { forbidden: SECRET_CANARY },
  )

  // PATCH CSRF checks: cookie without Origin, foreign Origin, cross-site, same-site -> 403 (even on invalid body!)
  for (const req of [
    makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', origin: null, rawBody: '{invalid' }),
    makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', origin: EVIL_ORIGIN, body: { models: { 'm-1': true } } }),
    makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', headers: { 'sec-fetch-site': 'cross-site' }, body: { models: { 'm-1': true } } }),
    makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', headers: { 'sec-fetch-site': 'same-site' }, body: { models: { 'm-1': true } } }),
  ]) {
    await assertAttachedContractError(await connectionModelsRoute.PATCH(req, connCtx), 403, 'originNotAllowed')
  }
  assert.equal(setConnectionModelsCalls, 0)

  // PATCH validation: non-JSON -> 415, oversized -> 413, invalid JSON/empty/extra/prototype keys -> 400
  const wrongType = await connectionModelsRoute.PATCH(
    makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', contentType: 'text/plain', rawBody: '{"models":{"m-1":true}}' }),
    connCtx,
  )
  await assertAttachedContractError(wrongType, 415, 'validationGeneric')

  await assertRouteError(
    await connectionModelsRoute.PATCH(
      makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', rawBody: JSON.stringify({ models: { 'm-1': true }, pad: 'a'.repeat(33_000) }) }),
      connCtx,
    ),
    413,
    'MESSAGE_TOO_LONG',
    { param: 'body', fromDefineRoute: true },
  )

  const invalidBodies = [
    '',
    '{bad json',
    JSON.stringify({ models: {} }),
    JSON.stringify({ models: { 'm-1': true }, extra: true }),
    JSON.stringify({ models: { '  padded  ': true } }),
    JSON.stringify({ models: { 'bad\x00key': true } }),
    '{"models":{"__proto__":true}}',
    '{"models":{"constructor":true}}',
    '{"models":{"prototype":true}}',
  ]
  for (const rawBody of invalidBodies) {
    await assertRouteError(
      await connectionModelsRoute.PATCH(
        makeReq(`/api/connections/${CONN_1}/models`, { method: 'PATCH', rawBody }),
        connCtx,
      ),
      400,
      'VALIDATION_ERROR',
    )
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(setConnectionModelsCalls, 0)

  // PATCH stateless Postgres-idempotent Idempotency-Key: validates malformed key, echoes valid key, converges identically on retry without volatile RAM cache.
  await assertRouteError(
    await connectionModelsRoute.PATCH(
      makeReq(`/api/connections/${CONN_1}/models`, {
        method: 'PATCH',
        headers: { [IDEMPOTENCY_KEY_HEADER]: '   ' },
        body: { models: { 'a-model': true } },
      }),
      connCtx,
    ),
    400,
    'VALIDATION_ERROR',
    { param: IDEMPOTENCY_KEY_HEADER, fromDefineRoute: true },
  )

  const idemKey = `models-patch-${Date.now()}`
  const p1 = await connectionModelsRoute.PATCH(
    makeReq(`/api/connections/${CONN_1}/models`, {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
      body: { models: { 'b-model': false, 'a-model': true } },
    }),
    connCtx,
  )
  assert.equal(p1.status, 200)
  assertStripeHeaders(p1, undefined, idemKey)
  const p1Body = await p1.json()
  assert.equal(setConnectionModelsCalls, 1)
  assert.deepEqual(lastSetModelsUpdates, { 'a-model': true, 'b-model': false })

  // Retrying the same state-setter converges to the exact same payload and still runs live ownership checks.
  const p2 = await connectionModelsRoute.PATCH(
    makeReq(`/api/connections/${CONN_1}/models`, {
      method: 'PATCH',
      headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
      body: { models: { 'a-model': true, 'b-model': false } },
    }),
    connCtx,
  )
  assert.equal(p2.status, 200)
  assertStripeHeaders(p2, undefined, idemKey)
  assert.deepEqual(await p2.json(), p1Body)
  assert.equal(setConnectionModelsCalls, 2)

  // If ownership/connection is revoked before retry, stateless handler fails closed 404 (never serves stale RAM cache).
  setConnectionModelsHandler = async () => { throw new ActionFailureError('executionAccountUnavailable') }
  await assertAttachedContractError(
    await connectionModelsRoute.PATCH(
      makeReq(`/api/connections/${CONN_2}/models`, {
        method: 'PATCH',
        headers: { [IDEMPOTENCY_KEY_HEADER]: idemKey },
        body: { models: { 'a-model': true, 'b-model': false } },
      }),
      { params: Promise.resolve({ id: CONN_2 }) },
    ),
    404,
    'executionAccountUnavailable',
  )
  setConnectionModelsHandler = async (_u, _id, updates) =>
    Object.entries(updates).map(([id, enabled]) => ({ id, known: true, enabled }))

  // PAT without Origin succeeds inside its workspace, rejects cross-workspace header with 403.
  apiSession = makePatSession(WS_A)
  const patOk = await connectionModelsRoute.PATCH(
    makeReq(`/api/connections/${CONN_1}/models`, {
      method: 'PATCH',
      origin: null,
      cookie: null,
      body: { models: { 'm-pat': true } },
    }),
    connCtx,
  )
  assert.equal(patOk.status, 200)
  await assertAttachedContractError(
    await connectionModelsRoute.PATCH(
      makeReq(`/api/connections/${CONN_1}/models`, {
        method: 'PATCH',
        origin: null,
        cookie: null,
        headers: { 'x-mikka-workspace-id': WS_B },
        body: { models: { 'm-pat': true } },
      }),
      connCtx,
    ),
    403,
    'workspaceAccessDenied',
  )
})

// ---------------------------------------------------------------------------
// 6. GET /api/captures/[captureId]
// ---------------------------------------------------------------------------
test('GET /api/captures/[captureId] preserves binary & byte-range streaming while enforcing auth, PAT scope, media allowlist, and Stripe error envelopes', async () => {
  const capCtx = { params: Promise.resolve({ captureId: CAP_1 }) }

  // Full binary 200 response preserves bytes, security headers, and Stripe headers.
  const full = await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, {
    headers: { [REQUEST_ID_HEADER]: 'req-cap-full-1' },
  }), capCtx)
  assert.equal(full.status, 200)
  assertStripeHeaders(full, 'req-cap-full-1')
  assert.equal(full.headers.get('content-type'), 'image/png')
  assert.equal(full.headers.get('content-length'), '8')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(full.headers.get('content-security-policy'), "sandbox; default-src 'none'")
  assert.equal(full.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(full.headers.get('referrer-policy'), 'no-referrer')
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), readCaptureResult!.bytes)

  // Single byte range 206 Partial Content and 416 Range Not Satisfiable preserved.
  const partial = await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, {
    headers: { range: 'bytes=0-3', [REQUEST_ID_HEADER]: 'req-cap-range-1' },
  }), capCtx)
  assert.equal(partial.status, 206)
  assertStripeHeaders(partial, 'req-cap-range-1')
  assert.equal(partial.headers.get('content-range'), 'bytes 0-3/8')
  assert.equal(partial.headers.get('content-length'), '4')
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

  const unsatisfiable = await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, {
    headers: { range: 'bytes=99-120' },
  }), capCtx)
  assert.equal(unsatisfiable.status, 416)
  assertStripeHeaders(unsatisfiable)
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */8')

  // Unauthenticated -> 401 AUTH_REQUIRED Stripe error envelope.
  apiSession = null
  await assertRouteError(await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`), capCtx), 401, 'AUTH_REQUIRED')
  apiSession = makeHumanSession()

  // Cross-site -> 403, unexpected query -> 400, non-UUID -> anti-enumeration 404 (zero DB read!).
  const readsBefore = readCaptureCalls
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { headers: { 'sec-fetch-site': 'cross-site' } }), capCtx),
    403,
    'WORKSPACE_ACCESS_DENIED',
  )
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}?download=1`), capCtx),
    400,
    'VALIDATION_ERROR',
    { param: 'download' },
  )
  const invalidUuidRes = await captureRoute.GET(makeReq('/api/captures/not-a-uuid'), { params: Promise.resolve({ captureId: 'not-a-uuid' }) })
  await assertRouteError(invalidUuidRes, 404, 'RESOURCE_NOT_FOUND')
  assert.equal(readCaptureCalls, readsBefore)

  // PAT workspace mismatch (x-mikka-workspace-id) -> anti-enumeration 404.
  apiSession = makePatSession(WS_A)
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, {
      origin: null,
      cookie: null,
      headers: { 'x-mikka-workspace-id': WS_B },
    }), capCtx),
    404,
    'RESOURCE_NOT_FOUND',
  )

  // captureOutsideToken -> anti-enumeration 404 without calling readCapture.
  captureOutsideTokenResult = true
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { origin: null, cookie: null }), capCtx),
    404,
    'RESOURCE_NOT_FOUND',
  )
  assert.equal(readCaptureCalls, readsBefore)
  captureOutsideTokenResult = false

  // Missing / unowned capture -> 404 RESOURCE_NOT_FOUND.
  readCaptureResult = null
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { origin: null, cookie: null }), capCtx),
    404,
    'RESOURCE_NOT_FOUND',
  )

  // Disallowed media type (e.g. corrupted HTML/SVG) -> fail-closed 500 INTERNAL_ERROR.
  readCaptureResult = {
    id: CAP_1,
    kind: 'image',
    contentType: 'text/html',
    title: 'Bad',
    size: 5,
    durationMs: null,
    source: 'local',
    createdAt: '2026-12-25T00:00:00.000Z',
    bytes: new Uint8Array([60, 104, 116, 109, 108]),
  }
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { origin: null, cookie: null }), capCtx),
    500,
    'INTERNAL_ERROR',
  )

  // WorkspaceError thrown downstream -> anti-enumeration 404; storage crash -> 503 UPSTREAM_UNAVAILABLE with zero secret leak.
  readCaptureThrows = new WorkspaceError('workspaceAccessDenied')
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { origin: null, cookie: null }), capCtx),
    404,
    'RESOURCE_NOT_FOUND',
  )
  readCaptureThrows = new Error(`r2 storage failure ${SECRET_CANARY}`)
  await assertRouteError(
    await captureRoute.GET(makeReq(`/api/captures/${CAP_1}`, { origin: null, cookie: null }), capCtx),
    503,
    'UPSTREAM_UNAVAILABLE',
    { forbidden: SECRET_CANARY },
  )
})
