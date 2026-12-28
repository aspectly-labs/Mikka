import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, beforeEach, mock, test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { withBasePath } from '@/lib/base-path'
import { DEFAULT_CREDIT_CONVERSION, deriveMachineSkuCatalog } from '@/lib/billing/catalog-client'
import { verifyStripeSignature } from '@/lib/billing/stripe'
import { CloudServiceError } from '@/lib/cloud-services/errors'
import { GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE } from '@/lib/github/personal-connection-contract'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { isMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'
import {
  SLACK_CALLBACK_PATH,
  SLACK_INSTALL_RETURN_PATH,
  SLACK_SCOPES,
  SLACK_STATE_COOKIE,
} from '@/lib/slack/install-provider'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { WorkspaceError } from '@/lib/workspace-error'

const ORIGIN = 'https://mikka.test'
const EVIL_ORIGIN = 'https://evil.example'
const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const STRIPE_SECRET = 'synthetic_stripe_webhook_secret_canary'
const SECRET_CANARY = 'synthetic_oauth_secret_canary_999'
const SLACK_HANDOFF = 'h'.repeat(43)
const SLACK_OAUTH_STATE = 'o'.repeat(43)
const SLACK_RETURN_PATH = SLACK_INSTALL_RETURN_PATH

type MockUser = {
  id: string
  name: string
  email: string
  image: string | null
  [tokenWorkspace]?: string
}

type MockSession = {
  user: MockUser
  session: { id: string }
  tokenId?: string
  tokenWorkspaceId?: string
}

let currentSession: MockSession | null = null
let webhookSecret: string | null = STRIPE_SECRET
let catalogFailure: Error | null = null
let catalogCalls: Array<{ workspaceId?: string | null; includeE2BMachineSkus?: boolean }> = []
let stripeEventCalls: unknown[] = []
let stripeEventFailure: Error | null = null
let cardSetupCalls = 0
let cardCheckoutCalls = 0
let billingViewCalls: unknown[][] = []
let billingMutateCalls: unknown[][] = []
let billingMutateFailure: Error | null = null
let githubCloud = false
let githubPersistedAccountId: string | null = '4242'
let githubDisconnectCalls: Array<{ viewerId: string; githubAccountId?: string }> = []
let githubCloudInstallUrl: string | null = null
let githubCloudInstallError: Error | null = null
let githubAppConfigSlug: string | null = 'mikka-github'
let githubAuthorizeUrlOverride: string | null = null
let githubToolsCatalogue: Record<string, unknown> = {
  app: 'github',
  count: 1,
  readOnlyCount: 1,
  truncated: false,
  tools: [{ name: 'get_file_contents', displayName: 'Get file contents', readOnly: true }],
}
let slackMemberRole: 'admin' | 'member' | null = 'admin'
let slackUninstallOk = true
let slackStartInstallCalls = 0
let slackUnlinkCalls = 0
let slackUninstallCalls = 0
let slackUpdatePrefsCalls = 0
let slackAcceptedInstalls: string[] = []
let slackStates = new Map<string, 'handoff' | 'oauth'>()
let cookieJar = new Map<string, string>()

const savedEnv = {
  SLACK_APP_ID: process.env.SLACK_APP_ID,
  SLACK_CLIENT_ID: process.env.SLACK_CLIENT_ID,
  SLACK_CLIENT_SECRET: process.env.SLACK_CLIENT_SECRET,
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  MIKKA_EDITION: process.env.MIKKA_EDITION,
  GITHUB_APP_ID: process.env.GITHUB_APP_ID,
  GITHUB_APP_SLUG: process.env.GITHUB_APP_SLUG,
}
const realFetch = globalThis.fetch

function makeHumanSession(userId = 'user-1', sessionId = 'sess-human-1'): MockSession {
  return {
    user: { id: userId, name: 'Test User', email: `${userId}@example.invalid`, image: null },
    session: { id: sessionId },
  }
}

function makePatSession(workspaceId = WS_A, userId = 'user-1', tokenId = 'pat-1'): MockSession {
  const user: MockUser = { id: userId, name: 'Test User', email: `${userId}@example.invalid`, image: null }
  Object.defineProperty(user, tokenWorkspace, { value: workspaceId, configurable: true })
  return {
    user,
    session: { id: `pat:${tokenId}` },
    tokenId,
    tokenWorkspaceId: workspaceId,
  }
}

function signedStripeRequest(body: string, options: { validSig?: boolean; requestId?: string; headers?: Record<string, string> } = {}) {
  const timestamp = Math.floor(Date.now() / 1000)
  const sig = createHmac('sha256', STRIPE_SECRET).update(`${timestamp}.${body}`).digest('hex')
  const signature = `t=${timestamp},v1=${options.validSig === false ? '0'.repeat(64) : sig}`
  return new Request(`${ORIGIN}/api/billing/stripe`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signature,
      ...(options.requestId ? { [REQUEST_ID_HEADER]: options.requestId } : {}),
      ...options.headers,
    },
    body,
  })
}

function assertStripeHeaders(res: Response, expectedRequestId?: string) {
  const reqId = res.headers.get(REQUEST_ID_HEADER)
  assert.ok(reqId, 'X-Request-Id header must be present')
  if (expectedRequestId) {
    assert.equal(reqId, expectedRequestId)
  } else {
    assert.match(reqId, /^req_[0-9a-f-]{36}$/i)
  }
  assert.equal(res.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(res.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
  return reqId
}

async function assertCanonicalError(
  res: Response,
  expectedStatus: number,
  expectedCode: MikkaErrorContract['code'],
  expectedParam?: string,
) {
  assert.equal(res.status, expectedStatus)
  const reqId = assertStripeHeaders(res)
  const body = await res.json() as { error: MikkaErrorContract }
  assert.equal(isMikkaErrorContract(body.error), true, `expected valid MikkaErrorContract, got ${JSON.stringify(body)}`)
  assert.equal(body.error.code, expectedCode)
  assert.equal(body.error.httpStatus, expectedStatus)
  assert.equal(body.error.requestId, reqId)
  if (expectedParam !== undefined) {
    assert.equal(body.error.param, expectedParam)
  }
  assert.equal(JSON.stringify(body).includes(SECRET_CANARY), false, 'error response must never leak secret values')
  return body.error
}

let catalogRoute: typeof import('../app/api/billing/catalog/route')
let stripeWebhookRoute: typeof import('../app/api/billing/stripe/route')
let workspaceBillingRoute: typeof import('../app/api/workspaces/[workspaceId]/billing/route')
let githubRoute: typeof import('../app/api/integrations/github/route')
let githubConnectionRoute: typeof import('../app/api/integrations/github/connection/route')
let githubConnectRoute: typeof import('../app/api/integrations/github/connect/route')
let githubInstallRoute: typeof import('../app/api/integrations/github/install/route')
let githubToolsRoute: typeof import('../app/api/integrations/github/tools/route')
let slackRoute: typeof import('../app/api/integrations/slack/route')
let slackConnectRoute: typeof import('../app/api/integrations/slack/connect/route')
let slackCallbackRoute: typeof import('../app/api/integrations/slack/callback/route')

before(async () => {
  const authMock = {
    api: {
      getSession: async () => currentSession,
    },
  }

  mock.module('@/lib/api-auth', {
    namedExports: {
      getApiSession: authMock.api.getSession,
      apiWorkspaceAllowed: (session: MockSession, workspaceId: string) =>
        !session.tokenWorkspaceId || session.tokenWorkspaceId.toLowerCase() === workspaceId.toLowerCase(),
    },
  })

  mock.module('@/lib/auth', {
    namedExports: {
      auth: authMock,
      authBaseURL: ORIGIN,
      MOBILE_APP_ORIGIN: 'mikka://',
    },
  })

  mock.module('@/lib/auth-config', {
    namedExports: {
      resolveAppOrigin: () => ORIGIN,
      MOBILE_APP_ORIGIN: 'mikka://',
    },
  })

  mock.module('@/lib/fresh-session', {
    namedExports: {
      withFreshSession: <T>(fn: () => T) => fn(),
    },
  })

  mock.module('@/lib/workspace-access', {
    namedExports: {
      WorkspaceError,
      loadWorkspaceContext: async (requestedId?: string) => {
        if (requestedId && requestedId !== WS_A && requestedId !== WS_B) {
          throw new WorkspaceError('workspaceAccessDenied')
        }
        const id = requestedId ?? currentSession?.tokenWorkspaceId ?? WS_A
        return {
          workspace: { id, name: 'Team', kind: 'team' as const },
          choices: [
            { id: WS_A, name: 'WS A', kind: 'team' as const },
            { id: WS_B, name: 'WS B', kind: 'team' as const },
          ],
          currentUserId: currentSession?.user.id ?? 'user-1',
          role: 'admin' as const,
          currentUser: { name: 'Test User', email: 'user@example.invalid', image: null },
        }
      },
    },
  })

  mock.module('@/lib/billing/catalog', {
    namedExports: {
      resolveBillingCatalog: async (options: { workspaceId?: string | null; includeE2BMachineSkus?: boolean } = {}) => {
        catalogCalls.push(options)
        if (catalogFailure) throw catalogFailure
        return {
          currency: 'usd',
          configured: true,
          plans: [],
          creditConversion: DEFAULT_CREDIT_CONVERSION,
          machineSkus: deriveMachineSkuCatalog(),
          activeOffer: null,
          fetchedAt: '2026-12-25T12:00:00.000Z',
        }
      },
    },
  })

  mock.module('@/lib/billing/stripe', {
    namedExports: {
      stripeConfig: () => (webhookSecret ? { webhookSecret } : null),
      verifyStripeSignature,
    },
  })

  mock.module('@/lib/billing/service', {
    namedExports: {
      applyStripeEvent: async (event: unknown) => {
        stripeEventCalls.push(event)
        if (stripeEventFailure) throw stripeEventFailure
        return true
      },
    },
  })

  mock.module('@/lib/abuse/card', {
    namedExports: {
      applyCardSetup: async () => { cardSetupCalls++ },
      applyCardCheckout: async () => { cardCheckoutCalls++ },
    },
  })

  mock.module('@/lib/billing/management', {
    namedExports: {
      billingManagementView: async (...args: unknown[]) => {
        billingViewCalls.push(args)
        return { scope: args[1], usage: { month: args[5] ?? '2026-12', costMicroUsd: 0, reservedMicroUsd: 0, unknownCalls: 0, externalUnknownRuns: 0, members: [] } }
      },
      mutateBillingManagement: async (...args: unknown[]) => {
        billingMutateCalls.push(args)
        if (billingMutateFailure) throw billingMutateFailure
        return { ok: true, url: 'https://billing.stripe.com/session/test_123' }
      },
    },
  })

  mock.module('@/lib/billing/budget-project-labels', {
    namedExports: { readBudgetProjectLabels: async () => [] },
  })
  mock.module('@/lib/billing/budget-thread-labels', {
    namedExports: { readBudgetThreadLabels: async () => [] },
  })
  mock.module('@/lib/billing/budget-run-labels', {
    namedExports: { readBudgetRunLabels: async () => [] },
  })

  mock.module('@/lib/cloud-services/runtime', {
    namedExports: {
      cloudRequest: async () => {
        if (githubCloudInstallError) throw githubCloudInstallError
        return Response.json({ url: githubCloudInstallUrl })
      },
    },
  })

  mock.module(new URL('../lib/github/app-config.ts', import.meta.url).href, {
    namedExports: {
      readGitHubAppConfig: async () => ({
        source: 'environment',
        id: '777',
        slug: githubAppConfigSlug,
        clientId: 'gh_client_fixture',
        clientSecret: SECRET_CANARY,
      }),
    },
  })

  mock.module(new URL('../lib/github/connection.ts', import.meta.url).href, {
    namedExports: {
      GITHUB_CONNECT_COOKIE: 'mikka-github-connect',
      GITHUB_CALLBACK_PATH: withBasePath('/api/auth/callback/github'),
      githubConnection: async () =>
        githubPersistedAccountId
          ? { githubAccountId: githubPersistedAccountId, githubLogin: 'octocat', accessToken: SECRET_CANARY }
          : null,
      githubConnectionToken: async () =>
        githubPersistedAccountId
          ? { token: SECRET_CANARY, githubAccountId: githubPersistedAccountId, expiresAt: null }
          : null,
      githubConnectConfigured: async () => true,
      disconnectGitHub: async (viewerId: string, githubAccountId?: string) => {
        githubDisconnectCalls.push({ viewerId, githubAccountId })
        if (!githubPersistedAccountId) return false
        if (githubAccountId !== undefined && githubAccountId !== githubPersistedAccountId) return false
        githubPersistedAccountId = null
        return true
      },
      githubAuthorizeURL: async (state: string) =>
        githubAuthorizeUrlOverride ?? `https://github.com/login/oauth/authorize?state=${state}`,
      sealGitHubSecret: async (value: string) => value,
      unsealGitHubSecret: async (value: string) => value,
      githubConnectUser: () => null,
      exchangeGitHubCode: async () => ({}),
      completeGitHubConnect: async () => {},
      startGitHubConnect: async (userId: string) => ({
        url: githubAuthorizeUrlOverride ?? 'https://github.com/login/oauth/authorize?state=ghc_fixture_state',
        state: 'ghc_fixture_state',
        cookie: {
          name: 'mikka-github-connect',
          value: `ghc_fixture_state.${userId}`,
          options: { httpOnly: true, sameSite: 'lax' as const, secure: true, path: withBasePath('/api/auth/callback/github'), maxAge: 600 },
        },
      }),
    },
  })

  mock.module('@/lib/github/connect-intent', {
    namedExports: {
      isIntentToken: (value: string | null) => typeof value === 'string' && /^ghi_[A-Za-z0-9_-]{43}$/.test(value),
      startLoopbackIntent: async () => null,
      claimConnectIntent: async () => ({ kind: 'claimed' }),
      finishLoopbackIntent: async () => null,
      isLoopbackState: () => false,
    },
  })

  mock.module('@/lib/app-tool-catalogue', {
    namedExports: {
      readAppToolCatalogue: async () => githubToolsCatalogue,
    },
  })

  mock.module('@/lib/db', {
    namedExports: {
      pool: {
        query: async (sql: string) => {
          if (sql.includes('cloud_service_bindings') && (githubCloud || githubCloudInstallUrl !== null || githubCloudInstallError !== null)) {
            return { rows: [{ revoked: false, scopes: ['github'] }], rowCount: 1 }
          }
          return { rows: [], rowCount: 0 }
        },
      },
    },
  })

  mock.module('@/lib/secrets/crypto', {
    namedExports: {
      secretsKey: () => Buffer.alloc(32, 1),
    },
  })

  mock.module('@/lib/task-workspace', {
    namedExports: {
      withTaskWorkspace: async (_user: unknown, _ws: string, fn: (ws: unknown, tx: unknown) => Promise<unknown>) => {
        const fakeTx = {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => (slackMemberRole ? [{ role: slackMemberRole }] : []),
              }),
            }),
          }),
        }
        return fn({}, fakeTx)
      },
    },
  })

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin === 'https://api.github.com') {
      if (url.pathname === '/user') return Response.json({ id: 4242, login: 'octocat' })
      if (url.pathname === '/user/installations') return Response.json({ installations: [{ id: 100, app_id: 777 }] })
      if (url.pathname === '/user/installations/100/repositories') {
        return Response.json({
          repositories: [
            { id: 91, full_name: 'aspectly-labs/Mikka', html_url: 'https://github.com/aspectly-labs/Mikka', private: false },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    }
    if (url.origin === 'https://slack.com') {
      if (url.pathname === '/api/users.conversations') {
        return Response.json({
          ok: true,
          channels: [{ id: 'C12345', name: 'general', is_archived: false, is_ext_shared: false }],
        })
      }
      if (url.pathname === '/api/oauth.v2.access') {
        return Response.json({
          ok: true,
          app_id: 'A123456',
          token_type: 'bot',
          is_enterprise_install: false,
          team: { id: 'T123', name: 'Acme' },
          authed_user: { id: 'U1' },
          bot_user_id: 'UBOT',
          access_token: SECRET_CANARY,
          scope: SLACK_SCOPES.join(','),
        })
      }
      if (url.pathname === '/api/auth.test') {
        return Response.json({ ok: true, team_id: 'T123', user_id: 'UBOT', bot_id: 'B123' })
      }
      if (url.pathname === '/api/apps.uninstall') {
        return Response.json({ ok: slackUninstallOk })
      }
    }
    throw new Error(`Unexpected outbound fetch in stripe-billing-integrations.test.ts: ${url.href}`)
  }) as typeof fetch

  mock.module('@/lib/slack/installation-store', {
    namedExports: {
      installationStatus: async () => ({
        teamName: 'Acme',
        connected: true,
        enabled: true,
        watched: ['C12345'],
        canUninstall: true,
        revoking: false,
        slackUserId: 'U1',
      }),
      installationCredential: async () => SECRET_CANARY,
      startInstall: async (_pool: unknown, _owner: string, _ws: string, purpose: 'handoff' | 'oauth') => {
        slackStartInstallCalls++
        const token = purpose === 'handoff' ? SLACK_HANDOFF : SLACK_OAUTH_STATE
        slackStates.set(token, purpose)
        return token
      },
      consumeInstall: async (_pool: unknown, _owner: string, token: string, purpose: 'handoff' | 'oauth') => {
        if (slackStates.get(token) !== purpose) return null
        slackStates.delete(token)
        return WS_A
      },
      acceptInstall: async (_pool: unknown, owner: string, workspace: string) => {
        slackAcceptedInstalls.push(`${owner}:${workspace}`)
      },
      unlinkMember: async () => { slackUnlinkCalls++ },
      uninstallForWorkspace: async () => {
        slackUninstallCalls++
        return slackUninstallOk
      },
      updatePreferences: async () => { slackUpdatePrefsCalls++ },
    },
  })

  mock.module('@/lib/server-runtime/headers', {
    namedExports: {
      cookies: async () => ({
        get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name)! } : undefined),
      }),
    },
  })

  ;[
    catalogRoute,
    stripeWebhookRoute,
    workspaceBillingRoute,
    githubRoute,
    githubConnectionRoute,
    githubConnectRoute,
    githubInstallRoute,
    githubToolsRoute,
    slackRoute,
    slackConnectRoute,
    slackCallbackRoute,
  ] = await Promise.all([
    import('../app/api/billing/catalog/route'),
    import('../app/api/billing/stripe/route'),
    import('../app/api/workspaces/[workspaceId]/billing/route'),
    import('../app/api/integrations/github/route'),
    import('../app/api/integrations/github/connection/route'),
    import('../app/api/integrations/github/connect/route'),
    import('../app/api/integrations/github/install/route'),
    import('../app/api/integrations/github/tools/route'),
    import('../app/api/integrations/slack/route'),
    import('../app/api/integrations/slack/connect/route'),
    import('../app/api/integrations/slack/callback/route'),
  ])
})

after(() => {
  globalThis.fetch = realFetch
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

beforeEach(() => {
  process.env.SLACK_APP_ID = 'A123456'
  process.env.SLACK_CLIENT_ID = 'c1'
  process.env.SLACK_CLIENT_SECRET = SECRET_CANARY
  process.env.BETTER_AUTH_URL = ORIGIN
  process.env.MIKKA_EDITION = 'community'
  process.env.GITHUB_APP_ID = '777'
  process.env.GITHUB_APP_SLUG = 'mikka-github'
  currentSession = makeHumanSession()
  webhookSecret = STRIPE_SECRET
  catalogFailure = null
  catalogCalls = []
  stripeEventCalls = []
  stripeEventFailure = null
  cardSetupCalls = 0
  cardCheckoutCalls = 0
  billingViewCalls = []
  billingMutateCalls = []
  billingMutateFailure = null
  githubCloud = false
  githubPersistedAccountId = '4242'
  githubDisconnectCalls = []
  githubCloudInstallUrl = null
  githubCloudInstallError = null
  githubAppConfigSlug = 'mikka-github'
  githubAuthorizeUrlOverride = null
  githubToolsCatalogue = {
    app: 'github',
    count: 1,
    readOnlyCount: 1,
    truncated: false,
    tools: [{ name: 'get_file_contents', displayName: 'Get file contents', readOnly: true }],
  }
  slackMemberRole = 'admin'
  slackUninstallOk = true
  slackStartInstallCalls = 0
  slackUnlinkCalls = 0
  slackUninstallCalls = 0
  slackUpdatePrefsCalls = 0
  slackAcceptedInstalls = []
  slackStates = new Map([[SLACK_HANDOFF, 'handoff']])
  cookieJar = new Map()
})

test('GET /api/billing/catalog validates queries with Zod, propagates X-Request-Id, and shields upstream errors', async () => {
  const ok = await catalogRoute.GET(
    new Request(`${ORIGIN}/api/billing/catalog?workspace=${WS_A}&include=e2b`, {
      headers: { [REQUEST_ID_HEADER]: 'client-catalog-1' },
    }),
  )
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'client-catalog-1')
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(catalogCalls, [{ workspaceId: WS_A, includeE2BMachineSkus: true }])

  catalogCalls = []
  const badInclude = await catalogRoute.GET(new Request(`${ORIGIN}/api/billing/catalog?include=invalid`))
  await assertCanonicalError(badInclude, 400, 'VALIDATION_ERROR', 'include')

  const extraQuery = await catalogRoute.GET(new Request(`${ORIGIN}/api/billing/catalog?unexpected=1`))
  await assertCanonicalError(extraQuery, 400, 'VALIDATION_ERROR', 'unexpected')

  const dupWorkspace = await catalogRoute.GET(
    new Request(`${ORIGIN}/api/billing/catalog?workspace=${WS_A}&workspace=${WS_B}`),
  )
  await assertCanonicalError(dupWorkspace, 400, 'VALIDATION_ERROR', 'workspace')

  // Duplicate ?workspace= uniformly returns 400 VALIDATION_ERROR even for workspace-scoped PATs.
  currentSession = makePatSession(WS_A)
  const patDupWorkspace = await catalogRoute.GET(
    new Request(`${ORIGIN}/api/billing/catalog?workspace=${WS_B}&workspace=${WS_A}`),
  )
  await assertCanonicalError(patDupWorkspace, 400, 'VALIDATION_ERROR', 'workspace')
  currentSession = makeHumanSession()
  assert.equal(catalogCalls.length, 0)

  catalogFailure = new Error(`Stripe upstream error containing ${SECRET_CANARY}`)
  const upstreamErr = await catalogRoute.GET(new Request(`${ORIGIN}/api/billing/catalog`))
  await assertCanonicalError(upstreamErr, 503, 'UPSTREAM_UNAVAILABLE')
})

test('POST /api/billing/stripe preserves raw-body HMAC verification, enforces 1 MiB cap, validates event schema, and rethrows DB errors', async () => {
  const validPayload = JSON.stringify({ id: 'evt_123', type: 'invoice.paid', data: { object: { id: 'in_1' } } })

  // Unconfigured webhook secret -> 404 canonical envelope.
  webhookSecret = null
  const unconfigured = await stripeWebhookRoute.POST(signedStripeRequest(validPayload))
  await assertCanonicalError(unconfigured, 404, 'RESOURCE_NOT_FOUND')
  assert.equal(unconfigured.headers.get('cache-control'), 'no-store')
  webhookSecret = STRIPE_SECRET

  // Invalid HMAC signature -> 400 canonical envelope before JSON parsing.
  const badSig = await stripeWebhookRoute.POST(signedStripeRequest(validPayload, { validSig: false }))
  await assertCanonicalError(badSig, 400, 'VALIDATION_ERROR', 'stripe-signature')
  assert.equal(stripeEventCalls.length, 0)

  // Oversized body (> 1 MiB) -> 413 MESSAGE_TOO_LONG before signature/JSON processing.
  const hugePayload = 'x'.repeat(1_048_577)
  const oversized = await stripeWebhookRoute.POST(signedStripeRequest(hugePayload))
  await assertCanonicalError(oversized, 413, 'MESSAGE_TOO_LONG', 'body')
  assert.equal(stripeEventCalls.length, 0)

  // Signed malformed JSON & signed non-object / schema-invalid JSON -> 400 VALIDATION_ERROR.
  for (const invalidBody of ['{broken', 'null', '[]', JSON.stringify({ id: '', type: 'x', data: { object: {} } })]) {
    const badBody = await stripeWebhookRoute.POST(signedStripeRequest(invalidBody))
    await assertCanonicalError(badBody, 400, 'VALIDATION_ERROR', 'body')
  }
  assert.equal(stripeEventCalls.length, 0)

  // Valid signed event -> 200 { received: true } + X-Request-Id propagation.
  const ok = await stripeWebhookRoute.POST(signedStripeRequest(validPayload, { requestId: 'stripe-evt-req-1' }))
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok, 'stripe-evt-req-1')
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await ok.json(), { received: true })
  assert.equal(stripeEventCalls.length, 1)

  // Setup intents & checkout setup mode still dispatch cleanly.
  const setupRes = await stripeWebhookRoute.POST(
    signedStripeRequest(JSON.stringify({ id: 'evt_setup', type: 'setup_intent.succeeded', data: { object: { id: 'seti_1' } } })),
  )
  assert.equal(setupRes.status, 200)
  assert.equal(cardSetupCalls, 1)

  const checkoutSetupRes = await stripeWebhookRoute.POST(
    signedStripeRequest(
      JSON.stringify({ id: 'evt_cs', type: 'checkout.session.completed', data: { object: { mode: 'setup' } } }),
    ),
  )
  assert.equal(checkoutSetupRes.status, 200)
  assert.equal(cardCheckoutCalls, 1)

  // Transient DB failure MUST rethrow so Stripe retries.
  stripeEventFailure = new Error('transient db outage')
  await assert.rejects(stripeWebhookRoute.POST(signedStripeRequest(validPayload)), /transient db outage/)
})

test('GET and POST /api/workspaces/[workspaceId]/billing enforce strict Zod schemas, fail-closed auth/origin, and stateless live execution (zero RAM caching)', async () => {
  const ctxA = { params: Promise.resolve({ workspaceId: WS_A }) }
  const ctxB = { params: Promise.resolve({ workspaceId: WS_B }) }

  // GET strict query validation
  const badView = await workspaceBillingRoute.GET(
    new Request(`${ORIGIN}/api/workspaces/${WS_A}/billing?view=unknown-view`),
    ctxA,
  )
  await assertCanonicalError(badView, 400, 'VALIDATION_ERROR', 'view')

  const badBudgetWs = await workspaceBillingRoute.GET(
    new Request(`${ORIGIN}/api/workspaces/${WS_A}/billing?budgetWorkspace=not-a-uuid`),
    ctxA,
  )
  await assertCanonicalError(badBudgetWs, 400, 'VALIDATION_ERROR', 'budgetWorkspace')

  const dupMonth = await workspaceBillingRoute.GET(
    new Request(`${ORIGIN}/api/workspaces/${WS_A}/billing?month=2026-10&month=2026-11`),
    ctxA,
  )
  await assertCanonicalError(dupMonth, 400, 'VALIDATION_ERROR', 'month')
  assert.equal(billingViewCalls.length, 0)

  // POST Zod schema rejection & oversized body rejection
  const postBilling = (body: unknown, opts: { ws?: string; headers?: Record<string, string> } = {}) =>
    workspaceBillingRoute.POST(
      new Request(`${ORIGIN}/api/workspaces/${opts.ws ?? WS_A}/billing`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          ...opts.headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      opts.ws === WS_B ? ctxB : ctxA,
    )

  const unknownAction = await postBilling({ action: 'delete_everything', accountWorkspaceId: WS_A })
  await assertCanonicalError(unknownAction, 400, 'VALIDATION_ERROR')

  const badTopupAmount = await postBilling({ action: 'topup', amount: -50, locale: 'en', accountWorkspaceId: WS_A })
  await assertCanonicalError(badTopupAmount, 400, 'VALIDATION_ERROR', 'amount')

  const extraField = await postBilling({ action: 'portal', accountWorkspaceId: WS_A, injected: true })
  await assertCanonicalError(extraField, 400, 'VALIDATION_ERROR')

  const oversizedPost = await postBilling(JSON.stringify({ action: 'portal', pad: 'a'.repeat(20_000) }))
  await assertCanonicalError(oversizedPost, 413, 'MESSAGE_TOO_LONG', 'body')

  const expanded = await postBilling(`{"action":"budget","workspaceId":"${WS_A}","budget":{"values":[${'1e20,'.repeat(800)}0]}}`)
  assert.equal(expanded.status, 400)
  assert.deepEqual(await expanded.json(), { error: 'validationGeneric' })
  assert.equal(billingMutateCalls.length, 0)

  // Stateless execution: accepts incoming Idempotency-Key without echoing a false replay guarantee or caching live Stripe URLs.
  const first = await postBilling(
    { action: 'portal', accountWorkspaceId: WS_A },
    { headers: { [IDEMPOTENCY_KEY_HEADER]: 'billing-idem-1', [REQUEST_ID_HEADER]: 'bill-req-1' } },
  )
  assert.equal(first.status, 200)
  assertStripeHeaders(first, 'bill-req-1')
  assert.equal(first.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(first.headers.get('idempotency-replayed'), null)
  assert.deepEqual(await first.json(), { ok: true, url: 'https://billing.stripe.com/session/test_123' })
  assert.equal(billingMutateCalls.length, 1)

  // Repeat request with the same Idempotency-Key MUST execute live authorization/backend checks (never serve a cached Stripe URL after demotion/revocation).
  billingMutateFailure = new WorkspaceError('workspaceAccessDenied')
  const revokedRepeat = await postBilling(
    { action: 'portal', accountWorkspaceId: WS_A },
    { headers: { [IDEMPOTENCY_KEY_HEADER]: 'billing-idem-1', [REQUEST_ID_HEADER]: 'bill-req-2' } },
  )
  assert.equal(revokedRepeat.status, 403)
  assertStripeHeaders(revokedRepeat, 'bill-req-2')
  assert.equal(revokedRepeat.headers.get('idempotency-replayed'), null)
  assert.equal(billingMutateCalls.length, 2, 'must re-run live requireWorkspace authorization on every call')
  billingMutateFailure = null

  // Non-JSON Content-Type fails closed.
  const badContentType = await postBilling(
    { action: 'portal', accountWorkspaceId: WS_A },
    { headers: { 'content-type': 'text/plain' } },
  )
  assert.equal(badContentType.status, 403)
})

test('GitHub JSON routes enforce Zod validation, PAT fencing, zero secret leakage, stateless execution, and naturally idempotent DELETE', async () => {
  // GET /api/integrations/github rejects unexpected query params & PATs, preserves backward-compatible JSON
  const ghBadQuery = await githubRoute.GET(new Request(`${ORIGIN}/api/integrations/github?viewerId=other`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(ghBadQuery, 400, 'VALIDATION_ERROR', 'viewerId')

  const ghOk = await githubRoute.GET(
    new Request(`${ORIGIN}/api/integrations/github`, {
      headers: {
        cookie: 'session=synthetic',
        accept: GITHUB_PERSONAL_CONNECTION_MEDIA_TYPE,
        [REQUEST_ID_HEADER]: 'gh-read-1',
      },
    }),
  )
  assert.equal(ghOk.status, 200)
  assertStripeHeaders(ghOk, 'gh-read-1')
  const ghBody = await ghOk.json() as Record<string, unknown>
  assert.equal(ghBody.connected, true)
  assert.equal(ghBody.githubAccountId, '4242')
  assert.equal(JSON.stringify(ghBody).includes(SECRET_CANARY), false)

  // DELETE /api/integrations/github/connection enforces human-session-only PAT fencing BEFORE bodySchema,
  // Zod validation, and stateless target-checked disconnect (zero RAM caching or false Idempotency-Key echo)
  const deleteConn = (body: unknown, headers: Record<string, string> = {}) =>
    githubConnectionRoute.DELETE(
      new Request(`${ORIGIN}/api/integrations/github/connection`, {
        method: 'DELETE',
        headers: {
          cookie: 'session=synthetic',
          origin: ORIGIN,
          'content-type': 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )

  // PAT bearer with even invalid body fails with 403 sessionRequired before bodySchema
  const patRejected = await deleteConn({ invalid: true }, { authorization: `Bearer mkp_${'a'.repeat(43)}` })
  assert.equal(patRejected.status, 403)
  assertStripeHeaders(patRejected)
  assert.deepEqual(await patRejected.json(), { error: 'sessionRequired' })

  // Invalid payload -> 400 canonical VALIDATION_ERROR
  const badAcc = await deleteConn({ viewerId: 'user-1', githubAccountId: 'not-numeric' })
  await assertCanonicalError(badAcc, 400, 'VALIDATION_ERROR', 'githubAccountId')

  // First valid DELETE accepts incoming Idempotency-Key without echoing a false replay guarantee and removes persisted connection
  const del1 = await deleteConn(
    { viewerId: 'user-1', githubAccountId: '4242' },
    { [IDEMPOTENCY_KEY_HEADER]: 'gh-del-1', [REQUEST_ID_HEADER]: 'gh-del-req-1' },
  )
  assert.equal(del1.status, 200)
  assertStripeHeaders(del1, 'gh-del-req-1')
  assert.equal(del1.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(del1.headers.get('idempotency-replayed'), null)
  assert.deepEqual(await del1.json(), { viewerId: 'user-1', githubAccountId: '4242' })
  assert.equal(githubDisconnectCalls.length, 1)

  // Second call executes live target-checked delete honestly (returns 409 githubDisconnectTargetChanged when row is gone)
  const delSecond = await deleteConn(
    { viewerId: 'user-1', githubAccountId: '4242' },
    { [IDEMPOTENCY_KEY_HEADER]: 'gh-del-1' },
  )
  assert.equal(delSecond.status, 409)
  assert.equal(delSecond.headers.get('idempotency-replayed'), null)
  assert.deepEqual(await delSecond.json(), { viewerId: 'user-1', error: 'githubDisconnectTargetChanged' })
  assert.equal(githubDisconnectCalls.length, 2)

  // Naturally idempotent DELETE /api/integrations/github: validates & echoes Idempotency-Key, rejects malformed keys/bodies,
  // and executes disconnectGitHub directly every time so re-linked connections are NEVER left live!
  githubPersistedAccountId = '4242'
  githubDisconnectCalls = []
  const legacyBadBody = await githubRoute.DELETE(
    new Request(`${ORIGIN}/api/integrations/github`, {
      method: 'DELETE',
      headers: { cookie: 'session=synthetic', origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ unexpected: true }),
    }),
  )
  await assertCanonicalError(legacyBadBody, 400, 'VALIDATION_ERROR', 'body')

  const legacyBadIdem = await githubRoute.DELETE(
    new Request(`${ORIGIN}/api/integrations/github`, {
      method: 'DELETE',
      headers: { cookie: 'session=synthetic', origin: ORIGIN, [IDEMPOTENCY_KEY_HEADER]: '   ' },
    }),
  )
  await assertCanonicalError(legacyBadIdem, 400, 'VALIDATION_ERROR', IDEMPOTENCY_KEY_HEADER)

  const legacyDel1 = await githubRoute.DELETE(
    new Request(`${ORIGIN}/api/integrations/github`, {
      method: 'DELETE',
      headers: { cookie: 'session=synthetic', origin: ORIGIN, [IDEMPOTENCY_KEY_HEADER]: 'gh-legacy-del-1' },
    }),
  )
  assert.equal(legacyDel1.status, 200)
  assert.equal(legacyDel1.headers.get(IDEMPOTENCY_KEY_HEADER), 'gh-legacy-del-1')
  assert.equal(legacyDel1.headers.get('idempotency-replayed'), null)
  assert.deepEqual(await legacyDel1.json(), { viewerId: 'user-1' })
  assert.equal(githubPersistedAccountId, null)
  assert.equal(githubDisconnectCalls.length, 1)

  // User re-links a new GitHub account, then calls DELETE again with the same Idempotency-Key:
  // must delete the newly linked account live (zero stale RAM replay!).
  githubPersistedAccountId = '9999'
  const legacyDel2 = await githubRoute.DELETE(
    new Request(`${ORIGIN}/api/integrations/github`, {
      method: 'DELETE',
      headers: { cookie: 'session=synthetic', origin: ORIGIN, [IDEMPOTENCY_KEY_HEADER]: 'gh-legacy-del-1' },
    }),
  )
  assert.equal(legacyDel2.status, 200)
  assert.equal(legacyDel2.headers.get(IDEMPOTENCY_KEY_HEADER), 'gh-legacy-del-1')
  assert.equal(legacyDel2.headers.get('idempotency-replayed'), null)
  assert.equal(githubPersistedAccountId, null, 're-linked GitHub connection must be deleted live, never left active')
  assert.equal(githubDisconnectCalls.length, 2)
})

test('GitHub OAuth connect, install redirect, and tools routes enforce URL safety, PAT fencing, Zod checks, and X-Request-Id', async () => {
  // GET /api/integrations/github/connect sets no-store + no-referrer + X-Request-Id on every 302
  const dupIntent = await githubConnectRoute.GET(
    new Request(`${ORIGIN}/api/integrations/github/connect?intent=a&intent=b`, {
      headers: { [REQUEST_ID_HEADER]: 'gh-connect-dup' },
    }),
  )
  assert.equal(dupIntent.status, 307)
  assertStripeHeaders(dupIntent, 'gh-connect-dup')
  assert.equal(dupIntent.headers.get('cache-control'), 'no-store')
  assert.equal(dupIntent.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(new URL(dupIntent.headers.get('location')!).searchParams.get('reason'), 'expired')

  // Untrusted GitHub authorize URL is refused fail-closed
  githubAuthorizeUrlOverride = 'https://evil.example/oauth/authorize'
  const badAuthUrl = await githubConnectRoute.GET(new Request(`${ORIGIN}/api/integrations/github/connect`))
  assert.equal(badAuthUrl.status, 307)
  assert.equal(new URL(badAuthUrl.headers.get('location')!).origin, ORIGIN)
  assert.equal(new URL(badAuthUrl.headers.get('location')!).searchParams.get('github'), 'link-failed')
  githubAuthorizeUrlOverride = null

  // GET /api/integrations/github/install: valid 302, PAT refusal, query rejection, and open-redirect defense
  const installOk = await githubInstallRoute.GET(
    new Request(`${ORIGIN}/api/integrations/github/install`, {
      headers: { cookie: 'session=synthetic', [REQUEST_ID_HEADER]: 'gh-install-1' },
    }),
  )
  assert.equal(installOk.status, 302)
  assertStripeHeaders(installOk, 'gh-install-1')
  assert.equal(installOk.headers.get('location'), 'https://github.com/apps/mikka-github/installations/new')
  assert.equal(installOk.headers.get('cache-control'), 'private, no-store')
  assert.equal(installOk.headers.get('referrer-policy'), 'no-referrer')

  const installBadQuery = await githubInstallRoute.GET(new Request(`${ORIGIN}/api/integrations/github/install?next=https://evil.example`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(installBadQuery, 400, 'VALIDATION_ERROR', 'next')

  currentSession = makePatSession(WS_A)
  const installPat = await githubInstallRoute.GET(new Request(`${ORIGIN}/api/integrations/github/install`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(installPat, 403, 'WORKSPACE_ACCESS_DENIED')
  currentSession = makeHumanSession()

  githubCloudInstallUrl = 'https://evil.example/apps/mikka-github/installations/new'
  const installOpenRedirect = await githubInstallRoute.GET(new Request(`${ORIGIN}/api/integrations/github/install`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(installOpenRedirect, 503, 'UPSTREAM_UNAVAILABLE')
  githubCloudInstallUrl = null

  githubCloudInstallError = new CloudServiceError('cloud_access_denied')
  const installCloudErr = await githubInstallRoute.GET(new Request(`${ORIGIN}/api/integrations/github/install`, { headers: { cookie: 'session=synthetic' } }))
  const cloudContract = await assertCanonicalError(installCloudErr, 403, 'WORKSPACE_ACCESS_DENIED')
  assert.equal(cloudContract.sourceCode, 'cloud_access_denied')
  githubCloudInstallError = null

  // GET /api/integrations/github/tools: PAT refusal, unexpected query rejection, corrupted upstream Zod guard
  currentSession = makePatSession(WS_A)
  const toolsPat = await githubToolsRoute.GET(new Request(`${ORIGIN}/api/integrations/github/tools`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(toolsPat, 403, 'WORKSPACE_ACCESS_DENIED')
  currentSession = makeHumanSession()

  const toolsBadQuery = await githubToolsRoute.GET(new Request(`${ORIGIN}/api/integrations/github/tools?app=slack`, { headers: { cookie: 'session=synthetic' } }))
  await assertCanonicalError(toolsBadQuery, 400, 'VALIDATION_ERROR', 'app')

  githubToolsCatalogue = { app: 'github', count: -1, readOnlyCount: 0, truncated: false, tools: 'corrupt' }
  const toolsCorrupt = await githubToolsRoute.GET(new Request(`${ORIGIN}/api/integrations/github/tools`, { headers: { cookie: 'session=synthetic' } }))
  assert.equal(toolsCorrupt.status, 502)
  assertStripeHeaders(toolsCorrupt)
  assert.deepEqual(await toolsCorrupt.json(), { viewerId: 'user-1', error: 'githubUnavailable' })
})

test('Slack API, connect, and callback routes enforce Zod schemas, stateless non-cached secrets, constant-time state checks, and OAuth safety', async () => {
  // GET /api/integrations/slack query validation + PAT workspace fencing + backward-compatible response
  const missingWs = await slackRoute.GET(new Request(`${ORIGIN}/api/integrations/slack`))
  await assertCanonicalError(missingWs, 400, 'VALIDATION_ERROR', 'workspaceId')

  const badChannels = await slackRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack?workspaceId=${WS_A}&channels=2`),
  )
  await assertCanonicalError(badChannels, 400, 'VALIDATION_ERROR', 'channels')

  const extraSlackQuery = await slackRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack?workspaceId=${WS_A}&extra=1`),
  )
  await assertCanonicalError(extraSlackQuery, 400, 'VALIDATION_ERROR', 'extra')

  currentSession = makePatSession(WS_B)
  const crossPatGet = await slackRoute.GET(new Request(`${ORIGIN}/api/integrations/slack?workspaceId=${WS_A}`))
  assert.equal(crossPatGet.status, 403)
  assertStripeHeaders(crossPatGet)
  assert.deepEqual(await crossPatGet.json(), { error: 'workspaceAccessDenied' })
  currentSession = makeHumanSession()

  const slackGetOk = await slackRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack?workspaceId=${WS_A}&channels=1`, {
      headers: { [REQUEST_ID_HEADER]: 'slack-get-1' },
    }),
  )
  assert.equal(slackGetOk.status, 200)
  assertStripeHeaders(slackGetOk, 'slack-get-1')
  const slackGetBody = await slackGetOk.json() as Record<string, unknown>
  assert.equal(slackGetBody.configured, true)
  assert.equal(slackGetBody.workspaceId, WS_A)
  assert.equal(JSON.stringify(slackGetBody).includes(SECRET_CANARY), false)

  // POST /api/integrations/slack: origin, PAT, viewer mismatch, Zod schema, stateless execution (zero secret caching)
  const postSlack = (body: unknown, headers: Record<string, string> = {}) =>
    slackRoute.POST(
      new Request(`${ORIGIN}/api/integrations/slack`, {
        method: 'POST',
        headers: {
          cookie: 'session=synthetic',
          origin: ORIGIN,
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    )

  const slackBadOrigin = await postSlack(
    { operation: 'connect', workspaceId: WS_A, viewerId: 'user-1' },
    { origin: EVIL_ORIGIN },
  )
  assert.equal(slackBadOrigin.status, 403)
  assertStripeHeaders(slackBadOrigin)

  const slackBadOp = await postSlack({ operation: 'invalid_op', workspaceId: WS_A, viewerId: 'user-1' })
  await assertCanonicalError(slackBadOp, 400, 'VALIDATION_ERROR')

  const slackViewerMismatch = await postSlack({ operation: 'connect', workspaceId: WS_A, viewerId: 'other-user' })
  await assertCanonicalError(slackViewerMismatch, 403, 'WORKSPACE_ACCESS_DENIED')

  currentSession = makePatSession(WS_A)
  const slackPatPost = await postSlack({ operation: 'connect', workspaceId: WS_A, viewerId: 'user-1' })
  await assertCanonicalError(slackPatPost, 403, 'WORKSPACE_ACCESS_DENIED')
  currentSession = makeHumanSession()

  // Connect accepts incoming Idempotency-Key without echoing a false replay guarantee or caching plaintext OAuth intents
  const connect1 = await postSlack(
    { operation: 'connect', workspaceId: WS_A, viewerId: 'user-1' },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-connect-idem-1', [REQUEST_ID_HEADER]: 'slack-post-1' },
  )
  assert.equal(connect1.status, 200)
  assertStripeHeaders(connect1, 'slack-post-1')
  assert.equal(connect1.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(connect1.headers.get('idempotency-replayed'), null)
  assert.deepEqual(await connect1.json(), { intent: SLACK_HANDOFF })
  assert.equal(slackStartInstallCalls, 1)

  const connect2 = await postSlack(
    { operation: 'connect', workspaceId: WS_A, viewerId: 'user-1' },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-connect-idem-1' },
  )
  assert.equal(connect2.status, 200)
  assert.equal(connect2.headers.get('idempotency-replayed'), null)
  assert.equal(slackStartInstallCalls, 2, 'single-use OAuth handoff tokens must never be cached in RAM')

  // Unlink executes cleanly
  const unlinkRes = await postSlack({ operation: 'unlink', workspaceId: WS_A, viewerId: 'user-1' })
  assert.equal(unlinkRes.status, 200)
  assert.deepEqual(await unlinkRes.json(), { ok: true })
  assert.equal(slackUnlinkCalls, 1)

  // Failed uninstall (503) returns backward-compatible code + valid errorContract; revoking membership fails closed live
  slackUninstallOk = false
  const uninstallFail = await postSlack(
    { operation: 'uninstall', workspaceId: WS_A, viewerId: 'user-1' },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-uninstall-1' },
  )
  assert.equal(uninstallFail.status, 503)
  const uninstallReqId = assertStripeHeaders(uninstallFail)
  const uninstallFailBody = await uninstallFail.json() as { error: string; requestId: string; errorContract: MikkaErrorContract }
  assert.equal(uninstallFailBody.error, 'slackProviderUnavailable')
  assert.equal(uninstallFailBody.requestId, uninstallReqId)
  assert.equal(isMikkaErrorContract(uninstallFailBody.errorContract), true)
  assert.equal(slackUninstallCalls, 1)

  slackUninstallOk = true
  const uninstallOk = await postSlack(
    { operation: 'uninstall', workspaceId: WS_A, viewerId: 'user-1' },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-uninstall-1' },
  )
  assert.equal(uninstallOk.status, 200)
  assert.deepEqual(await uninstallOk.json(), { ok: true })
  assert.equal(slackUninstallCalls, 2)

  // Revoked member replaying same Idempotency-Key cannot bypass live workspace membership check
  slackMemberRole = null
  const uninstallRevoked = await postSlack(
    { operation: 'uninstall', workspaceId: WS_A, viewerId: 'user-1' },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-uninstall-1' },
  )
  await assertCanonicalError(uninstallRevoked, 404, 'RESOURCE_NOT_FOUND')
  assert.equal(slackUninstallCalls, 2)
  slackMemberRole = 'admin'

  // Configure validates watched channel allowlist and executes live without volatile caching
  const badChannelCfg = await postSlack({
    operation: 'configure',
    workspaceId: WS_A,
    viewerId: 'user-1',
    enabled: true,
    watched: ['C99999'],
  })
  await assertCanonicalError(badChannelCfg, 400, 'VALIDATION_ERROR', 'watched')
  assert.equal(slackUpdatePrefsCalls, 0)

  const okCfg = await postSlack(
    { operation: 'configure', workspaceId: WS_A, viewerId: 'user-1', enabled: true, watched: ['C12345'] },
    { [IDEMPOTENCY_KEY_HEADER]: 'slack-cfg-idem-1' },
  )
  assert.equal(okCfg.status, 200)
  assert.equal(okCfg.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.deepEqual(await okCfg.json(), { ok: true })
  assert.equal(slackUpdatePrefsCalls, 1)

  // GET /api/integrations/slack/connect rejects duplicate intent and untrusted Slack authorize URL fail-closed
  const dupSlackIntent = await slackConnectRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack/connect?intent=${SLACK_HANDOFF}&intent=${SLACK_HANDOFF}`, {
      headers: { [REQUEST_ID_HEADER]: 'slack-connect-dup' },
    }),
  )
  assert.equal(dupSlackIntent.status, 307)
  assertStripeHeaders(dupSlackIntent, 'slack-connect-dup')
  assert.equal(dupSlackIntent.headers.get('cache-control'), 'no-store')
  assert.equal(dupSlackIntent.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(new URL(dupSlackIntent.headers.get('location')!).pathname + new URL(dupSlackIntent.headers.get('location')!).search, SLACK_RETURN_PATH)

  delete process.env.SLACK_APP_ID
  slackStates.set(SLACK_HANDOFF, 'handoff')
  const unconfiguredSlackAuth = await slackConnectRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack/connect?intent=${SLACK_HANDOFF}&settings=integrations`),
  )
  assert.equal(unconfiguredSlackAuth.status, 307)
  assert.equal(new URL(unconfiguredSlackAuth.headers.get('location')!).origin, ORIGIN)
  process.env.SLACK_APP_ID = 'A123456'

  // Valid Slack connect -> callback end-to-end with real defineRoute headers and cookie clearing
  slackStates.set(SLACK_HANDOFF, 'handoff')
  const startRes = await slackConnectRoute.GET(
    new Request(`${ORIGIN}/api/integrations/slack/connect?intent=${SLACK_HANDOFF}&settings=integrations`, {
      headers: { [REQUEST_ID_HEADER]: 'slack-oauth-start' },
    }),
  )
  assert.equal(startRes.status, 307)
  assertStripeHeaders(startRes, 'slack-oauth-start')
  assert.equal(new URL(startRes.headers.get('location')!).origin, 'https://slack.com')
  for (const cookie of startRes.headers.getSetCookie()) {
    const [name, value] = cookie.split(';')[0].split('=')
    cookieJar.set(name, decodeURIComponent(value))
  }
  assert.equal(cookieJar.get(SLACK_STATE_COOKIE), SLACK_OAUTH_STATE)
  assert.equal(cookieJar.get(SLACK_SETTINGS_RETURN_COOKIE), `${SLACK_OAUTH_STATE}.integrations`)

  // Duplicate state param or control-char code fails closed without accepting install
  const dupStateCb = await slackCallbackRoute.GET(
    new Request(`${ORIGIN}${SLACK_CALLBACK_PATH}?state=${SLACK_OAUTH_STATE}&state=${SLACK_OAUTH_STATE}&code=abc`),
  )
  assert.equal(dupStateCb.status, 307)
  assertStripeHeaders(dupStateCb)
  assert.equal(slackAcceptedInstalls.length, 0)

  const ctrlCodeCb = await slackCallbackRoute.GET(
    new Request(`${ORIGIN}${SLACK_CALLBACK_PATH}?state=${SLACK_OAUTH_STATE}&code=${encodeURIComponent('bad\x00code')}`),
  )
  assert.equal(ctrlCodeCb.status, 307)
  assert.equal(slackAcceptedInstalls.length, 0)

  // Behind TLS-terminating proxy (http:// request URL with https:// platform.redirect), cookie clearing MUST keep Secure
  const proxiedInvalidCb = await slackCallbackRoute.GET(
    new Request(`http://mikka.test${SLACK_CALLBACK_PATH}?state=invalid`),
  )
  assert.equal(proxiedInvalidCb.status, 307)
  for (const cookieName of [SLACK_STATE_COOKIE, SLACK_SETTINGS_RETURN_COOKIE]) {
    const cleared = proxiedInvalidCb.headers.getSetCookie().find(c => c.startsWith(`${cookieName}=`))
    assert.ok(cleared?.includes('Max-Age=0') && cleared?.includes('Secure'), `expected ${cookieName} cleared with Secure behind TLS proxy`)
  }

  // Re-seed oauth state & complete valid callback
  slackStates.set(SLACK_OAUTH_STATE, 'oauth')
  const validCb = await slackCallbackRoute.GET(
    new Request(`${ORIGIN}${SLACK_CALLBACK_PATH}?state=${SLACK_OAUTH_STATE}&code=valid_code_123`, {
      headers: { [REQUEST_ID_HEADER]: 'slack-oauth-cb' },
    }),
  )
  assert.equal(validCb.status, 307)
  assertStripeHeaders(validCb, 'slack-oauth-cb')
  assert.equal(validCb.headers.get('cache-control'), 'no-store')
  assert.equal(validCb.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(
    new URL(validCb.headers.get('location')!).pathname + new URL(validCb.headers.get('location')!).search,
    withBasePath(`/settings?section=integrations&workspace=${WS_A}&app=slack&installation=connected`),
  )
  assert.deepEqual(slackAcceptedInstalls, [`user-1:${WS_A}`])
  // Verify cookies cleared (Max-Age=0, Secure)
  for (const cookieName of [SLACK_STATE_COOKIE, SLACK_SETTINGS_RETURN_COOKIE]) {
    const cleared = validCb.headers.getSetCookie().find(c => c.startsWith(`${cookieName}=`))
    assert.ok(cleared?.includes('Max-Age=0') && cleared?.includes('Secure'), `expected ${cookieName} to be cleared with Secure`)
  }
})

