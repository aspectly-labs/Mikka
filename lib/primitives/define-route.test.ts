import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { z } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { sessionMustBeFresh } from '@/lib/fresh-session'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'
import { isMikkaErrorContract, type MikkaErrorContract } from './error-contract'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  DEFAULT_MAX_BODY_BYTES,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
  createRouteGuard,
  defineRoute,
  routeError,
  routeJson,
  type RouteGuardDependencies,
} from './define-route'

const ORIGIN = 'https://api.mikka.test'
const CONFIGURED_ORIGIN = 'https://app.mikka.test'
const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'

function makeHumanSession(userId = 'user-1', sessionId = 'sess-1'): ApiSession {
  const user: ApiSession['user'] = {
    id: userId,
    name: 'Alice',
    email: 'alice@example.test',
    image: null,
  }
  const principal: EnterprisePrincipal = { kind: 'session', sessionId }
  Object.defineProperty(user, enterprisePrincipal, { value: principal, configurable: true })
  return { user, session: { id: sessionId } }
}

function makePatSession(workspaceId = WS_A, userId = 'user-1', tokenId = 'tok-1'): ApiSession {
  const user: ApiSession['user'] = {
    id: userId,
    name: 'Alice',
    email: 'alice@example.test',
    image: null,
  }
  const principal: EnterprisePrincipal = { kind: 'pat', tokenId, workspaceId }
  Object.defineProperty(user, tokenWorkspace, { value: workspaceId, configurable: true })
  Object.defineProperty(user, enterprisePrincipal, { value: principal, configurable: true })
  return {
    user,
    session: { id: `pat:${tokenId}` },
    tokenWorkspaceId: workspaceId,
    tokenId,
  }
}

function makeWorkspaceLoaded(
  id = WS_A,
  role: 'admin' | 'member' = 'member',
  choices = [{ id, name: 'Team', kind: 'team' as const }],
) {
  return {
    workspace: { id, name: 'Team', kind: 'team' as const },
    choices,
    currentUserId: 'user-1',
    role,
    currentUser: { name: 'Alice', email: 'alice@example.test', image: null },
  }
}

function makeHarness(overrides: Partial<RouteGuardDependencies> = {}) {
  const loggedUsers: Array<string | null | undefined> = []
  const sessionCalls: Array<{ headers: Headers; query?: { disableCookieCache?: boolean } }> = []
  const workspaceCalls: Array<{ requestedId?: string; userId?: string }> = []
  let currentSession: ApiSession | null = makeHumanSession()
  let loadedWorkspace = makeWorkspaceLoaded()

  const guard = createRouteGuard({
    getSession: async options => {
      sessionCalls.push({ headers: new Headers(options.headers), query: options.query })
      return currentSession
    },
    appOrigin: CONFIGURED_ORIGIN,
    loadWorkspaceContext: async (requestedId, user) => {
      workspaceCalls.push({ requestedId, userId: user?.id })
      return loadedWorkspace
    },
    noteLogUser: userId => {
      loggedUsers.push(userId)
    },
    ...overrides,
  })

  return {
    guard,
    loggedUsers,
    sessionCalls,
    workspaceCalls,
    setSession(next: ApiSession | null) {
      currentSession = next
    },
    setLoadedWorkspace(next: ReturnType<typeof makeWorkspaceLoaded>) {
      loadedWorkspace = next
    },
  }
}

function req(
  path = '/api/test',
  init: { method?: string; headers?: HeadersInit; body?: BodyInit } = {},
) {
  return new Request(`${ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
  })
}

test('spec validation fails fast on invalid auth/origin/workspace combinations', () => {
  assert.throws(
    () =>
      defineRoute(
        // @ts-expect-error public routes cannot require workspace membership
        { auth: 'public', origin: 'any', workspace: 'member' },
        () => routeJson({ ok: true }),
      ),
    /requires workspace "none"/,
  )
  assert.throws(
    () =>
      defineRoute(
        // @ts-expect-error cron routes cannot require pat-scoped workspace
        { auth: 'cron-secret', origin: 'any', workspace: 'pat-scoped' },
        () => routeJson({ ok: true }),
      ),
    /requires workspace "none"/,
  )
  assert.throws(
    () =>
      // @ts-expect-error webhook routes require verifyWebhook
      defineRoute({ auth: 'webhook-signature', origin: 'any', workspace: 'none' },
        () => routeJson({ ok: true }),
      ),
    /requires a verifyWebhook function/,
  )
})

test('public route with origin: any allows unauthenticated cross-origin requests', async () => {
  const handler = defineRoute(
    { auth: 'public', origin: 'any', workspace: 'none' },
    async ctx => {
      assert.equal(ctx.user, null)
      assert.equal(ctx.session, null)
      assert.equal(ctx.workspace, null)
      return routeJson({ status: 'ok' })
    },
  )
  const response = await handler(req('/api/health', { headers: { origin: 'https://foreign.test' } }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'ok' })
})

test('origin: native-mobile-allowed allows mikka://, expo-origin, appOrigin, same-origin, and absent origin while blocking foreign origins', async () => {
  const harness = makeHarness()
  let reached = 0
  const handler = harness.guard(
    { auth: 'session', origin: 'native-mobile-allowed', workspace: 'none' },
    async ({ user }) => {
      reached++
      return routeJson({ userId: user.id })
    },
  )

  const allowedHeaders: HeadersInit[] = [
    {},
    { origin: ORIGIN },
    { origin: CONFIGURED_ORIGIN },
    { origin: 'mikka://app' },
    { 'expo-origin': 'mikka://app' },
    { origin: 'mikka://app', 'expo-origin': 'mikka://app' },
  ]
  for (const headers of allowedHeaders) {
    const res = await handler(req('/api/mobile/test', { method: 'POST', headers }))
    assert.equal(res.status, 200)
  }
  assert.equal(reached, allowedHeaders.length)

  const deniedHeaders: HeadersInit[] = [
    { origin: 'https://evil.test' },
    { origin: 'null' },
    { 'expo-origin': 'https://evil.test' },
    { origin: ORIGIN, 'expo-origin': 'https://evil.test' },
    { 'sec-fetch-site': 'cross-site' },
  ]
  for (const headers of deniedHeaders) {
    const res = await handler(req('/api/mobile/test', { method: 'POST', headers }))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { error: 'originNotAllowed' })
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
  }
  assert.equal(reached, allowedHeaders.length, 'denied origins never invoke the handler')
})

test('origin: same-origin-or-desktop allows desktop/same-origin and rejects mikka:// and cross-site browsers', async () => {
  const harness = makeHarness()
  const handler = harness.guard(
    { auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none' },
    async ({ user }) => routeJson({ userId: user.id }),
  )

  for (const headers of [
    {},
    { origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'none' },
  ] as HeadersInit[]) {
    assert.equal((await handler(req('/api/desktop/test', { method: 'POST', headers }))).status, 200)
  }

  for (const headers of [
    { origin: 'mikka://app' },
    { 'expo-origin': 'mikka://app' },
    { origin: 'https://evil.test' },
    { 'sec-fetch-site': 'cross-site' },
  ] as HeadersInit[]) {
    const res = await handler(req('/api/desktop/test', { method: 'POST', headers }))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { error: 'originNotAllowed' })
  }
})

test('auth: session returns 401 when unauthenticated and records the authenticated user', async () => {
  const harness = makeHarness()
  harness.setSession(null)
  const sessionRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none' },
    async ({ user }) => routeJson({ id: user.id }),
  )
  const res = await sessionRoute(req())
  assert.equal(res.status, 401)
  assert.deepEqual(await res.json(), { error: 'authRequired' })
  harness.setSession(makeHumanSession('user-42'))
  const ok = await sessionRoute(req())
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { id: 'user-42' })
  assert.equal(harness.loggedUsers.at(-1), 'user-42')
})

test('freshSession: true sets sessionMustBeFresh and requests disableCookieCache', async () => {
  const harness = makeHarness()
  let observedFresh = false
  const handler = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none', freshSession: true },
    async () => {
      observedFresh = sessionMustBeFresh()
      return routeJson({ fresh: observedFresh })
    },
  )

  assert.equal(sessionMustBeFresh(), false)
  const res = await handler(req())
  assert.equal(res.status, 200)
  assert.equal(observedFresh, true)
  assert.equal(harness.sessionCalls.at(-1)?.query?.disableCookieCache, true)
  assert.equal(sessionMustBeFresh(), false)
})

test('a fresh upload keeps the admitted user, session and PAT workspace before loading membership', async () => {
  for (const [before, after] of [
    [makeHumanSession(), makeHumanSession('user-2')],
    [makeHumanSession(), makeHumanSession('user-1', 'sess-2')],
    [makePatSession(), makePatSession(WS_B)],
  ]) {
    const harness = makeHarness()
    harness.setSession(before)
    const handler = harness.guard(
      { auth: 'session', origin: 'any', workspace: 'member', freshSession: true,
        bodySchema: z.strictObject({}).transform(() => harness.setSession(after)) },
      () => assert.fail('changed authority reached the writer'),
    )
    const result = await handler(req('/api/test', { method: 'POST', body: '{}' }))
    assert.equal(result.status, 401)
    assert.equal(harness.sessionCalls.length, 2)
    assert.deepEqual(harness.sessionCalls[1].query, { disableCookieCache: true, disableRefresh: true })
    assert.equal(harness.workspaceCalls.length, 0)
  }
})

test('an optional body only needs a second session read when uploaded', async () => {
  const harness = makeHarness()
  const handler = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'member', freshSession: true, maxBodyBytes: 32 },
    async ({ request }) => routeJson({ text: await request.text() }),
  )
  for (const body of [undefined, 'payload']) {
    const result = await handler(req('/api/test', { method: 'POST', body }))
    assert.deepEqual(await result.json(), { text: body ?? '' })
    assert.equal(harness.sessionCalls.splice(0).length, body ? 2 : 1)
    assert.equal(harness.workspaceCalls.splice(0).length, 1)
  }
})

test('auth: human-session-only refuses PAT bearers (even with cookie), PAT sessions, and delegated principals', async () => {
  const harness = makeHarness()
  let handlerCalls = 0
  const handler = harness.guard(
    { auth: 'human-session-only', origin: 'same-origin-or-desktop', workspace: 'none' },
    async ({ user }) => {
      handlerCalls++
      return routeJson({ id: user.id })
    },
  )

  // Explicit PAT bearer is refused immediately, even if accompanied by a valid browser cookie.
  const patBearerWithCookie = await handler(
    req('/api/sensitive', {
      headers: {
        authorization: `Bearer mkp_${'a'.repeat(43)}`,
        cookie: 'better-auth.session_token=valid',
      },
    }),
  )
  assert.equal(patBearerWithCookie.status, 403)
  assert.deepEqual(await patBearerWithCookie.json(), { error: 'patNotAllowed' })

  // Service/refresh bearers and anonymous calls get 401.
  for (const headers of [
    {},
    { authorization: `Bearer mksvc_${'a'.repeat(43)}` },
    { authorization: `Bearer mkmr_${'a'.repeat(43)}` },
  ] as HeadersInit[]) {
    const res = await handler(req('/api/sensitive', { headers }))
    assert.equal(res.status, 401)
    assert.deepEqual(await res.json(), { error: 'authRequired' })
  }

  // Defense in depth: if getSession somehow yields a PAT session, refuse with 403.
  harness.setSession(makePatSession(WS_A))
  const patSessionRes = await handler(
    req('/api/sensitive', { headers: { cookie: 'better-auth.session_token=valid' } }),
  )
  assert.equal(patSessionRes.status, 403)
  assert.deepEqual(await patSessionRes.json(), { error: 'patNotAllowed' })

  // Non-session enterprise principal (e.g. OAuth delegation) is refused with 403.
  const delegated = makeHumanSession()
  Object.defineProperty(delegated.user, enterprisePrincipal, {
    value: { kind: 'delegation', credentialId: 'cred-1', credentialKind: 'oauth' } satisfies EnterprisePrincipal,
    configurable: true,
  })
  harness.setSession(delegated)
  const delegatedRes = await handler(
    req('/api/sensitive', { headers: { cookie: 'better-auth.session_token=valid' } }),
  )
  assert.equal(delegatedRes.status, 403)
  assert.deepEqual(await delegatedRes.json(), { error: 'humanSessionRequired' })
  assert.equal(handlerCalls, 0)

  // Valid human cookie session succeeds.
  harness.setSession(makeHumanSession('human-1'))
  const okCookie = await handler(
    req('/api/sensitive', { headers: { cookie: 'better-auth.session_token=valid' } }),
  )
  assert.equal(okCookie.status, 200)
  assert.deepEqual(await okCookie.json(), { id: 'human-1' })

  // Valid desktop human signed bearer succeeds and strips ambient cookies.
  const desktopToken = 'd'.repeat(64)
  const okDesktop = await handler(
    req('/api/sensitive', {
      headers: { authorization: `Bearer ${desktopToken}`, cookie: 'ambient=1' },
    }),
  )
  assert.equal(okDesktop.status, 200)
  assert.equal(harness.sessionCalls.at(-1)?.headers.get('cookie'), null)
  assert.equal(harness.sessionCalls.at(-1)?.headers.get('authorization'), `Bearer ${desktopToken}`)
  assert.equal(handlerCalls, 2)
})

test('auth: cron-secret enforces CRON_SECRET presence and constant-time bearer match', async () => {
  const previous = process.env.CRON_SECRET
  const handler = defineRoute(
    { auth: 'cron-secret', origin: 'any', workspace: 'none' },
    async () => routeJson({ swept: true }),
  )
  try {
    delete process.env.CRON_SECRET
    assert.equal((await handler(req('/api/cron/test'))).status, 503)

    process.env.CRON_SECRET = 'cron-fixture-secret-0123456789'
    assert.equal((await handler(req('/api/cron/test'))).status, 401)
    assert.equal(
      (await handler(req('/api/cron/test', { headers: { authorization: 'Bearer wrong' } }))).status,
      401,
    )
    const ok = await handler(
      req('/api/cron/test', { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }),
    )
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { swept: true })
  } finally {
    if (previous === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = previous
  }
})

test('auth: webhook-signature runs verifier and forwards verified payload or canonical rejection', async () => {
  const handler = defineRoute(
    {
      auth: 'webhook-signature',
      origin: 'any',
      workspace: 'none',
      verifyWebhook: async request => {
        const sig = request.headers.get('x-sig')
        if (sig === 'raw-413') return new Response('too large', { status: 413 })
        if (sig !== 'valid') return { ok: false, status: 401, error: 'invalidSignature' }
        return { ok: true, payload: { eventId: 'evt-99' } }
      },
    },
    async ({ webhook }) => routeJson({ received: webhook?.eventId }),
  )

  const bad = await handler(req('/api/webhooks/test', { method: 'POST', headers: { 'x-sig': 'bad' } }))
  assert.equal(bad.status, 401)
  assert.deepEqual(await bad.json(), { error: 'invalidSignature' })
  assert.equal(bad.headers.get('cache-control'), 'no-store')

  const large = await handler(req('/api/webhooks/test', { method: 'POST', headers: { 'x-sig': 'raw-413' } }))
  assert.equal(large.status, 413)

  const ok = await handler(req('/api/webhooks/test', { method: 'POST', headers: { 'x-sig': 'valid' } }))
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { received: 'evt-99' })
})

test('workspace: pat-scoped enforces PAT workspace fencing on header, params, and assertWorkspaceAllowed', async () => {
  const harness = makeHarness()
  let handlerCalls = 0
  const handler = harness.guard(
    {
      auth: 'session',
      origin: 'native-mobile-allowed',
      workspace: 'pat-scoped',
      workspaceId: ({ params }) => params.workspaceId,
    },
    async ({ tokenWorkspaceId, requestedWorkspaceId, assertWorkspaceAllowed }) => {
      handlerCalls++
      const target = new URL('https://example.test').searchParams.get('unused') ?? WS_A
      assertWorkspaceAllowed(requestedWorkspaceId ?? target)
      return routeJson({ tokenWorkspaceId: tokenWorkspaceId ?? null, requestedWorkspaceId })
    },
  )

  // PAT pinned to WS_A calling WS_B via params -> 403 before handler runs.
  harness.setSession(makePatSession(WS_A))
  const wrongParam = await handler(req(`/api/workspaces/${WS_B}`), {
    params: Promise.resolve({ workspaceId: WS_B }),
  })
  assert.equal(wrongParam.status, 403)
  assert.deepEqual(await wrongParam.json(), { error: 'workspaceAccessDenied' })

  // PAT pinned to WS_A with mismatched x-mikka-workspace-id header -> 403 before handler runs.
  const wrongHeader = await handler(
    req('/api/items', { headers: { 'x-mikka-workspace-id': WS_B } }),
  )
  assert.equal(wrongHeader.status, 403)
  assert.deepEqual(await wrongHeader.json(), { error: 'workspaceAccessDenied' })

  // Malformed x-mikka-workspace-id header -> 403 before handler runs.
  const badUuid = await handler(
    req('/api/items', { headers: { 'x-mikka-workspace-id': 'not-a-uuid' } }),
  )
  assert.equal(badUuid.status, 403)
  assert.equal(handlerCalls, 0)

  // PAT pinned to WS_A calling WS_A -> 200.
  const matching = await handler(req(`/api/workspaces/${WS_A}`), {
    params: Promise.resolve({ workspaceId: WS_A }),
  })
  assert.equal(matching.status, 200)
  assert.deepEqual(await matching.json(), { tokenWorkspaceId: WS_A, requestedWorkspaceId: WS_A })
  assert.equal(handlerCalls, 1)

  // Handler-level assertWorkspaceAllowed mismatch catches WorkspaceError -> 403.
  const bodyFenceRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'pat-scoped' },
    async ({ assertWorkspaceAllowed }) => {
      assertWorkspaceAllowed(WS_B)
      return routeJson({ ok: true })
    },
  )
  const fenced = await bodyFenceRoute(req())
  assert.equal(fenced.status, 403)
  assert.deepEqual(await fenced.json(), { error: 'workspaceAccessDenied' })

  // Unscoped browser session is not fenced by PAT workspace.
  harness.setSession(makeHumanSession())
  assert.equal((await bodyFenceRoute(req())).status, 200)
})

test('workspace: member and admin resolve workspace context and enforce role boundaries', async () => {
  const harness = makeHarness()
  harness.setLoadedWorkspace(makeWorkspaceLoaded(WS_A, 'member'))

  const memberRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'member' },
    async ({ workspace }) => routeJson({ workspaceId: workspace.id, role: workspace.role }),
  )
  const adminRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'admin' },
    async ({ workspace }) => routeJson({ workspaceId: workspace.id, role: workspace.role }),
  )

  const memberOk = await memberRoute(req())
  assert.equal(memberOk.status, 200)
  assert.deepEqual(await memberOk.json(), { workspaceId: WS_A, role: 'member' })

  const adminDenied = await adminRoute(req())
  assert.equal(adminDenied.status, 403)
  assert.deepEqual(await adminDenied.json(), { error: 'workspaceAccessDenied' })

  harness.setLoadedWorkspace(makeWorkspaceLoaded(WS_A, 'admin'))
  const adminOk = await adminRoute(req())
  assert.equal(adminOk.status, 200)
  assert.deepEqual(await adminOk.json(), { workspaceId: WS_A, role: 'admin' })
})

test('WorkspaceError is always mapped to canonical 403/409 JSON and never leaks as HTTP 500', async () => {
  const harness = makeHarness()

  const cases: Array<[string, number, Record<string, unknown>]> = [
    ['workspaceAccessDenied', 403, { error: 'workspaceAccessDenied' }],
    ['workspaceMembershipSuspended', 403, { error: 'workspaceMembershipSuspended' }],
    ['workspaceLastAdmin', 409, { error: 'workspaceLastAdmin' }],
    ['billingPolicyChanged', 409, { error: 'billingPolicyChanged' }],
    [
      'billingAutoRechargeUnavailable',
      409,
      {
        error: 'billingAutoRechargeUnavailable',
        state: 'provider_unsupported',
        provider: 'stripe_managed_payments',
      },
    ],
    ['untrusted internal secret detail', 409, { error: 'generic' }],
  ]

  for (const [code, expectedStatus, expectedBody] of cases) {
    const handler = harness.guard(
      { auth: 'session', origin: 'any', workspace: 'none' },
      async () => {
        throw new WorkspaceError(code)
      },
    )
    const res = await handler(req())
    assert.equal(res.status, expectedStatus, code)
    assert.deepEqual(await res.json(), expectedBody, code)
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
  }

  // Non-WorkspaceError bugs still propagate so request logging and error monitoring observe them.
  const unexpected = new Error('boom')
  const crashingRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none' },
    async () => {
      throw unexpected
    },
  )
  await assert.rejects(() => crashingRoute(req()), error => error === unexpected)
})

test('onAuthFailure customizes 401/403 refusal envelopes fail-closed and optional catch-all params type-check', async () => {
  const harness = makeHarness()
  harness.setSession(null)

  const governanceRoute = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      onAuthFailure: () => Response.json(
        { error: { code: 'governance_denied', detail: 'access_denied' } },
        { status: 403, headers: { 'cache-control': 'private, no-store' } },
      ),
    },
    async () => routeJson({ ok: true }),
  )
  const denied = await governanceRoute(req('/api/me/security'))
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: { code: 'governance_denied', detail: 'access_denied' } })

  // A non-401/403 return from onAuthFailure is ignored fail-closed so auth can never be bypassed.
  const bypassAttempt = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      onAuthFailure: async () => routeJson({ leaked: true }, 200),
    },
    async () => routeJson({ ok: true }),
  )
  const closed = await bypassAttempt(req('/api/me/security'))
  assert.equal(closed.status, 401)
  assert.deepEqual(await closed.json(), { error: 'authRequired' })

  // Optional catch-all route params (`[[...resource]]`) are accepted by RouteHandlerParams.
  const scimRoute = harness.guard<'public', 'none', { connectionId: string; resource?: string[] }>(
    { auth: 'public', origin: 'any', workspace: 'none' },
    async ({ params }) => routeJson({ connectionId: params.connectionId, resource: params.resource ?? [] }),
  )
  const scimRes = await scimRoute(req('/api/scim/v2/conn-1'), {
    params: Promise.resolve({ connectionId: 'conn-1' }),
  })
  assert.equal(scimRes.status, 200)
  assert.deepEqual(await scimRes.json(), { connectionId: 'conn-1', resource: [] })
})

test('disableRefresh and fail-closed onOriginFailure/onAuthError work as specified', async () => {
  const harness = makeHarness()

  // disableRefresh forwards disableRefresh: true without renewing session cookies.
  const nonRenewing = harness.guard(
    { auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none', freshSession: true, disableRefresh: true },
    async ({ user }) => routeJson({ id: user.id }),
  )
  const ok = await nonRenewing(req('/api/account/deletion', { method: 'POST', headers: { origin: ORIGIN } }))
  assert.equal(ok.status, 200)
  assert.deepEqual(harness.sessionCalls.at(-1)?.query, { disableCookieCache: true, disableRefresh: true })

  // onOriginFailure preserves route-specific 401/403 contracts BEFORE auth runs and ignores bypass attempts fail-closed.
  const customOrigin = harness.guard(
    {
      auth: 'public',
      origin: 'same-origin-or-desktop',
      workspace: 'none',
      onOriginFailure: () => Response.json({ error: 'originRejected' }, { status: 403, headers: { 'x-custom': '1' } }),
    },
    async () => routeJson({ ok: true }),
  )
  const rejected = await customOrigin(req('/api/device-tokens/x/revoke', { method: 'POST', headers: { origin: 'https://evil.example' } }))
  assert.equal(rejected.status, 403)
  assert.deepEqual(await rejected.json(), { error: 'originRejected' })
  assert.equal(rejected.headers.get('x-custom'), '1')

  const sessionCallsBeforeForeignOrigin = harness.sessionCalls.length
  const legacy401Origin = harness.guard(
    {
      auth: 'human-session-only',
      origin: 'same-origin-or-desktop',
      workspace: 'none',
      freshSession: true,
      onOriginFailure: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
      onAuthFailure: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
    },
    async () => routeJson({ ok: true }),
  )
  const foreignOriginRefused = await legacy401Origin(
    req('/api/agent-cli-policy', {
      method: 'POST',
      headers: { origin: 'https://evil.example', cookie: 'better-auth.session_token=abc' },
    }),
  )
  assert.equal(foreignOriginRefused.status, 401)
  assert.deepEqual(await foreignOriginRefused.json(), { error: 'unauthorized' })
  assert.equal(harness.sessionCalls.length, sessionCallsBeforeForeignOrigin, 'foreign-origin writes must fail before session lookup')

  const badOriginHook = harness.guard(
    {
      auth: 'public',
      origin: 'same-origin-or-desktop',
      workspace: 'none',
      onOriginFailure: () => routeJson({ bypass: true }, 200),
    },
    async () => routeJson({ ok: true }),
  )
  const closedOrigin = await badOriginHook(req('/api/x', { method: 'POST', headers: { origin: 'https://evil.example' } }))
  assert.equal(closedOrigin.status, 403)
  assert.deepEqual(await closedOrigin.json(), { error: 'originNotAllowed' })

  // onAuthError maps thrown session-lookup outages to custom 5xx and rethrows if a non-5xx bypass is returned.
  const outage = new Error('session store unavailable')
  const outageGuard = createRouteGuard({
    getSession: async () => { throw outage },
    noteLogUser: () => {},
  })
  const secretRoute = outageGuard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      onAuthError: (_error, lookup) => {
        assert.equal(lookup, 'session')
        return Response.json({ error: 'secretsUnavailable' }, { status: 503 })
      },
    },
    async () => routeJson({ ok: true }),
  )
  const unavailable = await secretRoute(req('/api/secrets/delivery'))
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'secretsUnavailable' })

  const badAuthErrHook = outageGuard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      onAuthError: () => routeJson({ bypass: true }, 200),
    },
    async () => routeJson({ ok: true }),
  )
  await assert.rejects(() => badAuthErrHook(req('/api/secrets/delivery')), error => error === outage)

  const unavailableWorkspace = makeHarness({ loadWorkspaceContext: async () => { throw outage } }).guard(
    { auth: 'session', workspace: 'member', origin: 'any', onAuthError: (_error, lookup) => {
      assert.equal(lookup, 'workspace')
      return routeJson({ bypass: true }, 200)
    } },
    () => assert.fail('membership is required'),
  )
  await assert.rejects(() => unavailableWorkspace(req()), error => error === outage)
})

test('public routes without logging receive the request and echo its correlation ID', async () => {
  const publicRoute = defineRoute(
    { auth: 'public', origin: 'any', workspace: 'none' },
    ({ request }) => new Response(request.method),
  )
  const response = await publicRoute(req('/api/health', { headers: { [REQUEST_ID_HEADER]: 'public-health' } }))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'GET')
  assert.equal(response.headers.get(REQUEST_ID_HEADER), 'public-health')
})

test('onWorkspaceError preserves anti-enumeration 404 fail-closed', async () => {
  const harness = makeHarness()
  let handlerCalls = 0

  const antiEnumRoute = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'pat-scoped',
      onWorkspaceError: () => routeJson({ error: 'issueNotFound' }, 404),
    },
    async () => {
      handlerCalls++
      throw new WorkspaceError('workspaceAccessDenied')
    },
  )

  // Malformed x-mikka-workspace-id fails before handler runs and returns the route's anti-enumeration 404.
  const badHeader = await antiEnumRoute(req('/api/mobile/tasks/t1', {
    headers: { 'x-mikka-workspace-id': 'not-a-workspace' },
  }))
  assert.equal(badHeader.status, 404)
  assert.deepEqual(await badHeader.json(), { error: 'issueNotFound' })
  assert.equal(handlerCalls, 0)

  // Cross-workspace PAT mismatch also returns 404 before handler runs.
  harness.setSession(makePatSession(WS_A))
  const patMismatch = await antiEnumRoute(req('/api/mobile/tasks/t1', {
    headers: { 'x-mikka-workspace-id': WS_B },
  }))
  assert.equal(patMismatch.status, 404)
  assert.deepEqual(await patMismatch.json(), { error: 'issueNotFound' })
  assert.equal(handlerCalls, 0)

  // Handler-thrown WorkspaceError also routes through onWorkspaceError.
  harness.setSession(makeHumanSession())
  const handlerRefused = await antiEnumRoute(req('/api/mobile/tasks/t1'))
  assert.equal(handlerRefused.status, 404)
  assert.deepEqual(await handlerRefused.json(), { error: 'issueNotFound' })
  assert.equal(handlerCalls, 1)

  // A non-403/404/409 return from onWorkspaceError is ignored fail-closed.
  const bypassAttempt = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'pat-scoped',
      onWorkspaceError: async () => routeJson({ bypass: true }, 200),
    },
    async () => routeJson({ ok: true }),
  )
  const closed = await bypassAttempt(req('/api/mobile/tasks/t1', {
    headers: { 'x-mikka-workspace-id': 'not-a-workspace' },
  }))
  assert.equal(closed.status, 403)
  assert.deepEqual(await closed.json(), { error: 'workspaceAccessDenied' })

})

test('Stripe headers: X-Request-Id and API version/floor headers are attached to every defineRoute response', async () => {
  const harness = makeHarness()
  let observedRequestId = ''
  const handler = harness.guard(
    { auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none' },
    async ctx => {
      observedRequestId = ctx.requestId
      return routeJson({ requestId: ctx.requestId })
    },
  )

  // Generates req_<uuid> when client omits X-Request-Id.
  const generated = await handler(req('/api/items'))
  assert.equal(generated.status, 200)
  assert.match(observedRequestId, /^req_[0-9a-f-]{36}$/i)
  assert.equal(generated.headers.get(REQUEST_ID_HEADER), observedRequestId)
  assert.equal(generated.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(generated.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))

  // Preserves safe client correlation IDs and discards malformed/unsafe ones.
  const correlated = await handler(req('/api/items', { headers: { [REQUEST_ID_HEADER]: 'client_corr-123.abc:9' } }))
  assert.equal(correlated.headers.get(REQUEST_ID_HEADER), 'client_corr-123.abc:9')
  assert.equal(observedRequestId, 'client_corr-123.abc:9')

  const sanitized = await handler(req('/api/items', { headers: { [REQUEST_ID_HEADER]: 'bad id with spaces!' } }))
  assert.match(sanitized.headers.get(REQUEST_ID_HEADER) ?? '', /^req_[0-9a-f-]{36}$/i)

  // Attached on auth failure, origin failure, and immutable redirect responses too.
  const foreign = await handler(req('/api/items', { headers: { origin: 'https://evil.test' } }))
  assert.equal(foreign.status, 403)
  assert.match(foreign.headers.get(REQUEST_ID_HEADER) ?? '', /^req_[0-9a-f-]{36}$/i)
  assert.equal(foreign.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(foreign.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))

  harness.setSession(null)
  const unauth = await handler(req('/api/items'))
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get(REQUEST_ID_HEADER) ?? '', /^req_[0-9a-f-]{36}$/i)
  assert.equal(unauth.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))

  const redirectRoute = harness.guard(
    { auth: 'public', origin: 'any', workspace: 'none' },
    () => Response.redirect('https://app.mikka.test/done', 302),
  )
  const redirected = await redirectRoute(req('/api/redirect'))
  assert.equal(redirected.status, 302)
  assert.match(redirected.headers.get(REQUEST_ID_HEADER) ?? '', /^req_[0-9a-f-]{36}$/i)
  assert.equal(redirected.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(redirected.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
})

test('Stripe declarative bodySchema + maxBodyBytes validates typed payloads and refuses oversized/malformed bodies with MikkaErrorContract', async () => {
  const harness = makeHarness()
  assert.equal(DEFAULT_MAX_BODY_BYTES, 262_144)

  let handlerCalls = 0
  const schema = z.strictObject({
    title: z.string().min(1).max(80),
    nested: z.object({ count: z.number().int().positive() }).optional(),
  })
  const route = harness.guard(
    {
      auth: 'session',
      origin: 'same-origin-or-desktop',
      workspace: 'member',
      bodySchema: schema,
      maxBodyBytes: 128,
    },
    async ({ body, requestId }) => {
      handlerCalls++
      return routeJson({ title: body.title, count: body.nested?.count ?? 0, requestId }, 201)
    },
  )

  // Valid payload passes typed ctx.body.
  const ok = await route(req('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Ship Stripe contract', nested: { count: 3 } }),
  }))
  assert.equal(ok.status, 201)
  const okJson = await ok.json() as { title: string; count: number; requestId: string }
  assert.equal(okJson.title, 'Ship Stripe contract')
  assert.equal(okJson.count, 3)
  assert.equal(ok.headers.get(REQUEST_ID_HEADER), okJson.requestId)
  assert.equal(handlerCalls, 1)

  // Oversized body (> 128 bytes) -> 413 MESSAGE_TOO_LONG without invoking handler.
  const tooLarge = await route(req('/api/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'x'.repeat(200) }),
  }))
  assert.equal(tooLarge.status, 413)
  const tooLargeBody = await tooLarge.json() as { error: MikkaErrorContract & { requestId: string; param?: string } }
  assert.equal(tooLargeBody.error.code, 'MESSAGE_TOO_LONG')
  assert.equal(tooLargeBody.error.httpStatus, 413)
  assert.equal(tooLargeBody.error.param, 'body')
  assert.equal(tooLargeBody.error.requestId, tooLarge.headers.get(REQUEST_ID_HEADER))
  assert.equal(tooLarge.headers.get('cache-control'), 'private, no-store')

  // Streamed chunked body exceeding maxBodyBytes cancels early and returns 413.
  let pulled = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= 1024) { controller.close(); return }
      pulled += 64
      controller.enqueue(new Uint8Array(64).fill(0x61))
    },
  })
  const streamedTooLarge = await route(new Request(`${ORIGIN}/api/tasks`, {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit))
  assert.equal(streamedTooLarge.status, 413)
  assert.ok(pulled < 1024, `expected early stream cancel, pulled ${pulled}`)

  // Malformed JSON -> 400 VALIDATION_ERROR.
  const badJson = await route(req('/api/tasks', { method: 'POST', body: '{not-json' }))
  assert.equal(badJson.status, 400)
  const badJsonBody = await badJson.json() as { error: MikkaErrorContract & { requestId: string; param?: string } }
  assert.equal(badJsonBody.error.code, 'VALIDATION_ERROR')
  assert.equal(badJsonBody.error.param, 'body')

  // Schema validation error -> 400 VALIDATION_ERROR with offending field param.
  const badField = await route(req('/api/tasks', {
    method: 'POST',
    body: JSON.stringify({ title: 'ok', nested: { count: -5 } }),
  }))
  assert.equal(badField.status, 400)
  const badFieldBody = await badField.json() as { error: MikkaErrorContract & { requestId: string; param?: string } }
  assert.equal(badFieldBody.error.code, 'VALIDATION_ERROR')
  assert.equal(badFieldBody.error.param, 'nested.count')
  assert.equal(handlerCalls, 1, 'rejected payloads never invoke handler')

  // maxBodyBytes without bodySchema enforces limit while preserving readable body for handler.
  const rawBounded = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none', maxBodyBytes: 64 },
    async ({ request }) => routeJson({ echoed: await request.json() }),
  )
  const rawOk = await rawBounded(req('/api/raw', { method: 'POST', body: JSON.stringify({ a: 1 }) }))
  assert.equal(rawOk.status, 200)
  assert.deepEqual(await rawOk.json(), { echoed: { a: 1 } })
  const rawTooBig = await rawBounded(req('/api/raw', { method: 'POST', body: JSON.stringify({ a: 'z'.repeat(80) }) }))
  assert.equal(rawTooBig.status, 413)
})

test('Stripe Idempotency-Key contract validates required/optional headers, echoes valid keys, and rejects malformed keys', async () => {
  const harness = makeHarness()
  const requiredRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none', idempotency: 'required' },
    async ({ idempotencyKey }) => routeJson({ key: idempotencyKey }),
  )
  const optionalRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none', idempotency: 'optional' },
    async ({ idempotencyKey }) => routeJson({ key: idempotencyKey ?? null }),
  )

  // Missing key on required -> 400 VALIDATION_ERROR.
  const missing = await requiredRoute(req('/api/charges', { method: 'POST' }))
  assert.equal(missing.status, 400)
  const missingBody = await missing.json() as { error: { code: string; param: string; requestId: string } }
  assert.equal(missingBody.error.code, 'VALIDATION_ERROR')
  assert.equal(missingBody.error.param, IDEMPOTENCY_KEY_HEADER)
  assert.equal(missing.headers.get(IDEMPOTENCY_KEY_HEADER), null)

  // Missing key on optional -> 200 without Idempotency-Key header.
  const absentOptional = await optionalRoute(req('/api/charges', { method: 'POST' }))
  assert.equal(absentOptional.status, 200)
  assert.deepEqual(await absentOptional.json(), { key: null })
  assert.equal(absentOptional.headers.get(IDEMPOTENCY_KEY_HEADER), null)

  // Malformed keys (too long, control char, empty, non-ASCII Latin-1) -> 400 on both required & optional, never echoed.
  for (const badKey of ['', '   ', 'a'.repeat(256), 'bad\x7fkey', 'bad-\u00e9']) {
    for (const target of [requiredRoute, optionalRoute]) {
      const res = await target(req('/api/charges', { method: 'POST', headers: { [IDEMPOTENCY_KEY_HEADER]: badKey } }))
      assert.equal(res.status, 400)
      assert.equal(res.headers.get(IDEMPOTENCY_KEY_HEADER), null)
    }
  }

  // Valid key -> passed in ctx.idempotencyKey and echoed in response header.
  const validKey = 'idem_2026-12-25:abc123'
  const ok = await requiredRoute(req('/api/charges', { method: 'POST', headers: { [IDEMPOTENCY_KEY_HEADER]: validKey } }))
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { key: validKey })
  assert.equal(ok.headers.get(IDEMPOTENCY_KEY_HEADER), validKey)
})

test('routeError produces canonical MikkaErrorContract envelope and validateSpec rejects invalid Stripe options', async () => {
  const contract: MikkaErrorContract = {
    code: 'RATE_LIMITED',
    category: 'rate_limit',
    httpStatus: 429,
    retryable: true,
    primaryAction: { kind: 'retry' },
  }
  assert.equal(isMikkaErrorContract(contract), true)
  const res = routeError(contract, {
    requestId: 'req_test-429',
    param: 'prompt',
    headers: { 'Retry-After': '30' },
  })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('cache-control'), 'private, no-store')
  assert.equal(res.headers.get('retry-after'), '30')
  assert.equal(res.headers.get(REQUEST_ID_HEADER), 'req_test-429')
  assert.equal(res.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(res.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
  const body = await res.json() as { error: unknown }
  assert.equal(isMikkaErrorContract(body.error), true)
  assert.deepEqual(body, {
    error: {
      ...contract,
      requestId: 'req_test-429',
      param: 'prompt',
    },
  })

  // Malformed contract fails closed to 500 INTERNAL_ERROR; malformed requestId is replaced safely.
  const badContractRes = routeError({ code: 'NOT_A_CODE', stack: 'secret stack' } as unknown as MikkaErrorContract, {
    requestId: 'bad\r\nid with spaces',
    param: '../bad param!',
  })
  assert.equal(badContractRes.status, 500)
  const badContractBody = await badContractRes.json() as { error: MikkaErrorContract }
  assert.equal(isMikkaErrorContract(badContractBody.error), true)
  assert.equal(badContractBody.error.code, 'INTERNAL_ERROR')
  assert.match(badContractBody.error.requestId ?? '', /^req_[0-9a-f-]{36}$/i)
  assert.equal(badContractBody.error.requestId, badContractRes.headers.get(REQUEST_ID_HEADER))
  assert.equal(badContractBody.error.param, undefined)

  assert.throws(
    () => defineRoute(
      // @ts-expect-error invalid idempotency mode rejected at spec validation time
      { auth: 'public', origin: 'any', workspace: 'none', idempotency: 'always' },
      () => routeJson({ ok: true }),
    ),
    /invalid idempotency policy/,
  )
  assert.throws(
    () => defineRoute(
      { auth: 'public', origin: 'any', workspace: 'none', maxBodyBytes: 0 },
      () => routeJson({ ok: true }),
    ),
    /maxBodyBytes must be a positive safe integer/,
  )
  assert.throws(
    () => defineRoute(
      // @ts-expect-error invalid bodySchema rejected at spec validation time
      { auth: 'public', origin: 'any', workspace: 'none', bodySchema: {} },
      () => routeJson({ ok: true }),
    ),
    /bodySchema must be a Zod schema/,
  )
})

test('Stripe guards: locked/consumed bodies return 400 (never 500), AppRequest subclass properties survive maxBodyBytes, and request-log shares exact X-Request-Id', async t => {
  const harness = makeHarness()

  // 1. Already-locked / consumed body returns clean 400 VALIDATION_ERROR (never uncaught 500).
  const schemaRoute = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      bodySchema: z.object({ ok: z.boolean() }),
      maxBodyBytes: 128,
    },
    async ({ body }) => routeJson(body),
  )
  const lockedReq = req('/api/locked', { method: 'POST', body: JSON.stringify({ ok: true }) })
  const reader = lockedReq.body!.getReader()
  try {
    const lockedRes = await schemaRoute(lockedReq)
    assert.equal(lockedRes.status, 400)
    const lockedJson = await lockedRes.json() as { error: MikkaErrorContract }
    assert.equal(isMikkaErrorContract(lockedJson.error), true)
    assert.equal(lockedJson.error.code, 'VALIDATION_ERROR')
    assert.equal(lockedJson.error.param, 'body')
  } finally {
    reader.releaseLock()
  }

  const consumedReq = req('/api/consumed', { method: 'POST', body: JSON.stringify({ ok: true }) })
  await consumedReq.text()
  const consumedRes = await schemaRoute(consumedReq)
  assert.equal(consumedRes.status, 400)

  // 2. maxBodyBytes without bodySchema preserves AppRequest-like subclass properties (parsedUrl/cookies) and JSON body.
  class FakeAppRequest extends Request {
    readonly parsedUrl: URL
    readonly cookies: { get: (name: string) => { value: string } | undefined }
    constructor(url: string, init?: RequestInit) {
      super(url, init)
      this.parsedUrl = new URL(url)
      this.cookies = { get: name => (name === 'sid' ? { value: 'cookie-123' } : undefined) }
    }
  }
  const rawRoute = harness.guard(
    { auth: 'session', origin: 'any', workspace: 'none', maxBodyBytes: 128 },
    async ({ request }) => {
      const appReq = request as FakeAppRequest
      return routeJson({
        pathname: appReq.parsedUrl.pathname,
        cookie: appReq.cookies.get('sid')?.value ?? null,
        payload: await request.json(),
      })
    },
  )
  const appRes = await rawRoute(new FakeAppRequest(`${ORIGIN}/api/app-like`, {
    method: 'POST',
    body: JSON.stringify({ hello: 'world' }),
  }))
  assert.equal(appRes.status, 200)
  assert.deepEqual(await appRes.json(), {
    pathname: '/api/app-like',
    cookie: 'cookie-123',
    payload: { hello: 'world' },
  })

  // 3. withRequestLog logs the EXACT same X-Request-Id returned in ctx.requestId and response header.
  const logged: Array<{ msg: string; requestId: string }> = []
  t.mock.method(console, 'log', (line: unknown) => {
    if (typeof line === 'string' && line.startsWith('{')) {
      const parsed = JSON.parse(line) as { msg?: string; requestId?: string }
      if (parsed.msg && parsed.requestId) logged.push({ msg: parsed.msg, requestId: parsed.requestId })
    }
  })
  const loggedRoute = harness.guard(
    { route: '/api/stripe-correlation', auth: 'session', origin: 'any', workspace: 'none' },
    async ({ requestId }) => routeJson({ requestId }),
  )
  const corrRes = await loggedRoute(req('/api/stripe-correlation'))
  assert.equal(corrRes.status, 200)
  const corrHeader = corrRes.headers.get(REQUEST_ID_HEADER)
  const corrBody = await corrRes.json() as { requestId: string }
  assert.match(corrHeader ?? '', /^req_[0-9a-f-]{36}$/i)
  assert.equal(corrBody.requestId, corrHeader)
  const routeLogs = logged.filter(entry => entry.msg === 'api_request_started' || entry.msg === 'api_request')
  assert.equal(routeLogs.length, 2)
  assert.equal(routeLogs[0].requestId, corrHeader)
  assert.equal(routeLogs[1].requestId, corrHeader)
})

test('Stripe guards: deprecated policy attaches Deprecation, X-Mikka-Deprecated, and Sunset headers and rejects invalid specs', async () => {
  const deprecatedPolicy = Object.freeze({ id: 'legacy-project-api', sunset: '2027-03-01' })
  const harness = makeHarness()
  const deprecatedRoute = harness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      deprecated: deprecatedPolicy,
    },
    async () => routeJson({ ok: true }),
  )

  const okRes = await deprecatedRoute(req('/api/projects/legacy'))
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get('Deprecation'), 'true')
  assert.equal(okRes.headers.get('X-Mikka-Deprecated'), 'legacy-project-api')
  assert.equal(okRes.headers.get('Sunset'), 'Mon, 01 Mar 2027 00:00:00 GMT')

  const unauthHarness = makeHarness({ getSession: async () => null })
  const unauthDeprecated = unauthHarness.guard(
    {
      auth: 'session',
      origin: 'any',
      workspace: 'none',
      deprecated: deprecatedPolicy,
    },
    async () => routeJson({ ok: true }),
  )
  const deniedRes = await unauthDeprecated(req('/api/projects/legacy'))
  assert.equal(deniedRes.status, 401)
  assert.equal(deniedRes.headers.get('Deprecation'), 'true')
  assert.equal(deniedRes.headers.get('X-Mikka-Deprecated'), 'legacy-project-api')
  assert.equal(deniedRes.headers.get('Sunset'), 'Mon, 01 Mar 2027 00:00:00 GMT')

  for (const invalid of [
    { id: 'legacy', sunset: 'not-a-date' },
    { id: 'legacy', sunset: '2027-99-99' },
    { id: 'legacy', sunset: '2027-02-30' },
    { id: 'legacy\r\nX-Injected: 1', sunset: '2027-03-01' },
  ]) {
    assert.throws(
      () => defineRoute(
        { auth: 'public', origin: 'any', workspace: 'none', deprecated: invalid },
        () => routeJson({ ok: true }),
      ),
      /deprecated must specify a valid non-empty id and YYYY-MM-DD calendar sunset date/,
    )
  }
})
