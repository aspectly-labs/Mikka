import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, beforeEach, mock, test } from 'node:test'
import { HOSTED_API_FLOOR, HOSTED_API_VERSION } from '@mikka/protocol/version'
import { ActionFailureError } from '@/lib/action-error'
import { GovernanceError } from '@/lib/governance/errors'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import {
  API_FLOOR_HEADER,
  API_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@/lib/primitives/define-route'
import { isMikkaErrorContract } from '@/lib/primitives/error-contract'
import { tokenWorkspace } from '@/lib/tokens/principal'

const ORIGIN = 'https://mikka.example'
const WS_A = '11111111-1111-4111-8111-111111111111'
const WS_B = '22222222-2222-4222-8222-222222222222'
const UUID_1 = '33333333-3333-4333-8333-333333333333'
const UUID_2 = '44444444-4444-4444-8444-444444444444'
const BOT_1 = '55555555-5555-4555-8555-555555555555'
const GROUP_1 = '66666666-6666-4666-8666-666666666666'
const PREFIX_HEX = '0123456789abcdef0123456789abcdef'

type TestSession = {
  user: {
    id: string
    email: string
    name: string
    image: string | null
    [tokenWorkspace]?: string
    [enterprisePrincipal]?: { kind: 'session'; sessionId: string } | { kind: 'pat'; tokenId: string; workspaceId: string }
  }
  session: { id: string; createdAt: Date; updatedAt?: Date }
  tokenWorkspaceId?: string
  tokenId?: string
}

let currentSession: TestSession | null = null
let activeWorkspaceId = WS_A

// Account deletion state
let deletionCalls: unknown[][] = []
let cancelCalls: unknown[][] = []
let deletionFailTransient = false
let deletionSoleAdmin = false
let deletionLastOwner = false
let deletionCancellable = true
let deletionDelayGate: Promise<void> | null = null

// Bots store state
let listBotCalls: unknown[][] = []
let createBotCalls: unknown[][] = []
let listBotsError: unknown = null
let createBotError: unknown = null
let createBotDelayGate: Promise<void> | null = null

// Credentials route state
const credentialActors: string[] = []
const removals: Array<{ origin: string; username: string }> = []

// Agent sessions state
let agentHistoryCalls: unknown[][] = []
let agentHistoryError: Error | null = null
class MockAgentStoreError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

// Active agents state
let activeAgentCalls: unknown[][] = []
let memberCheckCalls: unknown[][] = []
let activeAgentsError = false
let activeGroupMember = true

// Coordinator overview state
let overviewCalls: unknown[][] = []
let overviewError: unknown = null

// Coordinator messages state
let openBotCalls: unknown[][] = []
let chatViewCalls: unknown[][] = []
let chatUpdateCalls: unknown[][] = []
let messagesError: unknown = null
let currentChatVersion = 'v1-abc'
let currentChatWorking = true
let currentChatFactoryFlow: Record<string, unknown> | undefined
let currentChatBodyFactoryFlow: Record<string, unknown> | null | undefined
let currentCoordinatorEnabled = true

// Coordinator attention state
let attentionBudgetCalls: string[] = []
let setAttentionCalls: Array<[string, boolean]> = []
let wakeCalls: string[] = []
let attentionError = false
let attentionEnabledState = true

class MockComputerError extends Error {
  constructor(public status: number, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

class MockE2BKeyError extends Error {
  constructor(public code: string, message = code) {
    super(message)
  }
}

function makeHumanSession(userId = 'user-1', email = 'owner@example.invalid', createdAt = new Date()): TestSession {
  const user: TestSession['user'] = { id: userId, email, name: 'Owner', image: null }
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'session', sessionId: `sess-${userId}` },
    configurable: true,
  })
  return { user, session: { id: `sess-${userId}`, createdAt } }
}

function makePatSession(workspaceId = WS_A, userId = 'user-1', email = 'owner@example.invalid'): TestSession {
  const user: TestSession['user'] = { id: userId, email, name: 'Owner', image: null }
  Object.defineProperty(user, tokenWorkspace, { value: workspaceId, configurable: true })
  Object.defineProperty(user, enterprisePrincipal, {
    value: { kind: 'pat', tokenId: 'tok-1', workspaceId },
    configurable: true,
  })
  return {
    user,
    session: { id: 'pat:tok-1', createdAt: new Date() },
    tokenWorkspaceId: workspaceId,
    tokenId: 'tok-1',
  }
}

function assertStripeHeaders(response: Response, expectedRequestId?: string) {
  const reqId = response.headers.get(REQUEST_ID_HEADER)
  assert.ok(reqId && reqId.length > 0, 'X-Request-Id header must be present')
  if (expectedRequestId) {
    assert.equal(reqId, expectedRequestId)
  } else {
    assert.match(reqId, /^req_[0-9a-f-]{36}$/i)
  }
  assert.equal(response.headers.get(API_VERSION_HEADER), String(HOSTED_API_VERSION))
  assert.equal(response.headers.get(API_FLOOR_HEADER), String(HOSTED_API_FLOOR))
}

async function assertStripeErrorEnvelope(
  response: Response,
  expectedStatus: number,
  expectedCode: string,
  expectedParam?: string,
  expectedRequestId?: string,
) {
  assert.equal(response.status, expectedStatus)
  assertStripeHeaders(response, expectedRequestId)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const payload = await response.json() as { error?: Record<string, unknown> }
  assert.ok(payload && typeof payload === 'object' && payload.error, 'expected structured { error } envelope')
  assert.equal(isMikkaErrorContract(payload.error), true, `invalid MikkaErrorContract: ${JSON.stringify(payload.error)}`)
  assert.equal(payload.error.code, expectedCode)
  assert.equal(payload.error.httpStatus, expectedStatus)
  assert.equal(payload.error.requestId, response.headers.get(REQUEST_ID_HEADER))
  if (expectedParam !== undefined) {
    assert.equal(payload.error.param, expectedParam)
  }
  return payload.error
}

let accountDeletionRoute: typeof import('../app/api/account/deletion/route')
let botsRoute: typeof import('../app/api/bots/route')
let credentialsRoute: typeof import('../app/api/credentials/route')
let agentSessionsRoute: typeof import('../app/api/agent/sessions/route')
let activeSessionsRoute: typeof import('../app/api/agent/sessions/active/route')
let coordinatorOverviewRoute: typeof import('../app/api/coordinator/overview/route')
let coordinatorMessagesRoute: typeof import('../app/api/coordinator/messages/route')
let coordinatorAttentionRoute: typeof import('../app/api/coordinator/attention/route')
let coordinatorRuntimeRoute: typeof import('../app/api/coordinator/runtime/route')

before(async () => {
  mock.module('@/lib/auth', {
    namedExports: {
      auth: {
        $context: Promise.resolve({ sessionConfig: { freshAge: 24 * 60 * 60 } }),
        api: { getSession: async () => currentSession },
      },
    },
  })
  mock.module('@/lib/api-auth', {
    namedExports: {
      getApiSession: async () => currentSession,
    },
  })
  mock.module('@/lib/workspace-access', {
    namedExports: {
      loadWorkspaceContext: async (requestedId?: string, user?: TestSession['user']) => {
        const resolvedId = requestedId ?? activeWorkspaceId
        return {
          workspace: { id: resolvedId, name: 'Team', kind: 'team' as const },
          choices: [
            { id: WS_A, name: 'Team A', kind: 'team' as const },
            { id: WS_B, name: 'Team B', kind: 'team' as const },
          ],
          currentUserId: user?.id ?? 'user-1',
          role: 'member' as const,
          currentUser: { name: user?.name ?? 'Owner', email: user?.email ?? 'owner@example.invalid', image: null },
        }
      },
    },
  })
  mock.module('@/lib/account/deletion-jobs', {
    namedExports: {
      requestAccountDeletion: async (...args: unknown[]) => {
        deletionCalls.push(args)
        if (deletionDelayGate) await deletionDelayGate
        if (deletionFailTransient) throw new Error('postgres connection refused secret://db')
        if (deletionLastOwner) throw new GovernanceError('last_owner')
        if (deletionSoleAdmin) return { ok: false, soleAdminOf: ['Team A'] }
        return { ok: true, id: args[2] as string }
      },
      readAccountDeletionReceipt: async (receiptId: string) => {
        if (receiptId !== UUID_1 && receiptId !== UUID_2) throw new Error('accountDeletionUnavailable')
        return { id: receiptId, stage: 'requested', remainingObjects: 0, blockedReasons: [], warnings: [] }
      },
      cancelAccountDeletion: async (...args: unknown[]) => {
        cancelCalls.push(args)
        if (deletionFailTransient) throw new Error('postgres transient timeout')
        return deletionCancellable
      },
    },
  })
  mock.module('@/lib/db', { namedExports: { db: {}, pool: {} } })
  mock.module('@/lib/secrets/flag', { namedExports: { E2BKeyError: MockE2BKeyError } })
  mock.module('@/lib/computer/store', {
    namedExports: {
      ComputerError: MockComputerError,
      ComputerStore: class MockComputerStore {
        async listBots(actor: { userId: string; workspaceId: string }) {
          listBotCalls.push([actor])
          if (listBotsError) throw listBotsError
          return [{ id: BOT_1, name: 'Scout', ownerId: actor.userId, workspaceId: actor.workspaceId }]
        }
        async createBot(actor: { userId: string; workspaceId: string }, name: string, input?: { id?: string; visibility?: string }) {
          createBotCalls.push([actor, name, input])
          if (createBotDelayGate) await createBotDelayGate
          if (createBotError) throw createBotError
          return {
            ownerId: actor.userId,
            workspaceId: actor.workspaceId,
            id: input?.id ?? BOT_1,
            name,
          }
        }
      },
    },
  })
  mock.module('@/lib/credentials/runtime', {
    namedExports: {
      credentialActor: async (session: TestSession) => {
        assert.equal(session, currentSession)
        credentialActors.push(session.user.id)
        return { userId: session.user.id, workspaceId: WS_A }
      },
      credentialStore: {
        list: async () => [{ origin: 'https://github.com', username: 'alice', authKind: 'password', lastUsedAt: null, createdAt: '2026-12-25T00:00:00.000Z' }],
        remove: async (_actor: unknown, origin: string, username: string) => {
          removals.push({ origin, username })
          return { status: 'revoked' }
        },
      },
    },
  })
  mock.module('@/lib/agent-store', {
    namedExports: {
      AgentStoreError: MockAgentStoreError,
      getAgentHistory: async (...args: unknown[]) => {
        agentHistoryCalls.push(args)
        if (agentHistoryError) throw agentHistoryError
        return { sessions: [], sessionId: args[1] ?? null, selectedSession: null, turns: [] }
      },
    },
  })
  const realActiveAgents = await import('../lib/active-agents')
  mock.module('@/lib/active-agents', {
    namedExports: {
      activeAgentsResponse: realActiveAgents.activeAgentsResponse,
      isConversationUserMember: async (_db: unknown, conversationId: string, userId: string, workspaceId?: string) => {
        memberCheckCalls.push([conversationId, userId, workspaceId])
        if (activeAgentsError) throw new Error('db-secret-connection-error')
        return activeGroupMember && conversationId === GROUP_1
      },
      listActiveAgents: async (_db: unknown, userId: string, _now?: Date, workspaceId?: string, conversationId?: string) => {
        activeAgentCalls.push([userId, workspaceId, conversationId])
        if (activeAgentsError) throw new Error('db-secret-connection-error')
        return [{
          id: BOT_1,
          kind: 'bot' as const,
          name: 'Scout',
          avatarUrl: null,
          startedAt: '2026-12-25T00:00:00.000Z',
          state: 'working' as const,
          runId: null,
          issueId: null,
        }]
      },
    },
  })
  mock.module('@/lib/coordinator/overview', {
    namedExports: {
      readCoordinatorOverview: async (user: { id: string }, workspaceId?: string) => {
        overviewCalls.push([user.id, workspaceId])
        if (overviewError) throw overviewError
        return { needsYou: [], running: [], pullRequests: [] }
      },
    },
  })
  mock.module('@/lib/coordinator/coordinator-bot', {
    namedExports: {
      openChatBotId: async (user: { id: string }, botId: string | null) => {
        openBotCalls.push([user.id, botId])
        if (messagesError) throw messagesError
        return BOT_1
      },
    },
  })
  mock.module('@/lib/coordinator/store', {
    namedExports: {
      chatVersion: async () => ({
        version: currentChatVersion,
        working: currentChatWorking,
        ...(currentChatFactoryFlow ? { factoryFlow: currentChatFactoryFlow } : {}),
      }),
      chatView: async (...args: unknown[]) => {
        chatViewCalls.push(args)
        const flow = currentChatBodyFactoryFlow === undefined ? currentChatFactoryFlow : currentChatBodyFactoryFlow
        return {
          working: flow?.workStatus === 'working', version: currentChatBodyFactoryFlow === undefined ? currentChatVersion : 'v2-new',
          messages: [{ id: 'm1', role: 'assistant', text: 'ready' }],
          ...(flow ? { factoryFlow: flow } : {}),
        }
      },
      chatUpdate: async (...args: unknown[]) => {
        chatUpdateCalls.push(args)
        const flow = currentChatBodyFactoryFlow === undefined ? currentChatFactoryFlow : currentChatBodyFactoryFlow
        return {
          working: flow?.workStatus === 'working', version: currentChatBodyFactoryFlow === undefined ? currentChatVersion : 'v2-new',
          messages: [{ id: 'm2', role: 'assistant', text: 'delta' }],
          ...(flow ? { factoryFlow: flow } : {}),
        }
      },
    },
  })
  mock.module('@/lib/coordinator/wake', {
    namedExports: {
      coordinatorEnabled: async () => currentCoordinatorEnabled,
      wakeCoordinator: async (userId: string) => {
        wakeCalls.push(userId)
      },
    },
  })
  mock.module('@/lib/attention/store', {
    namedExports: {
      attentionBudgets: async (userId: string) => {
        attentionBudgetCalls.push(userId)
        if (attentionError) throw new Error('secret-db-password-leak')
        return {
          enabled: attentionEnabledState,
          handoff: { open: true, remaining: 5 },
          notify: { open: true, remaining: 3 },
        }
      },
      setAttentionEnabled: async (userId: string, enabled: boolean) => {
        setAttentionCalls.push([userId, enabled])
        if (attentionError) throw new Error('secret-db-password-leak')
        attentionEnabledState = enabled
      },
    },
  })
  mock.module('@/lib/background', {
    namedExports: {
      afterJob: (_label: string, work: () => Promise<void> | void) => {
        void Promise.resolve(work())
      },
    },
  })

  accountDeletionRoute = await import('../app/api/account/deletion/route')
  botsRoute = await import('../app/api/bots/route')
  credentialsRoute = await import('../app/api/credentials/route')
  agentSessionsRoute = await import('../app/api/agent/sessions/route')
  activeSessionsRoute = await import('../app/api/agent/sessions/active/route')
  coordinatorOverviewRoute = await import('../app/api/coordinator/overview/route')
  coordinatorMessagesRoute = await import('../app/api/coordinator/messages/route')
  coordinatorAttentionRoute = await import('../app/api/coordinator/attention/route')
  coordinatorRuntimeRoute = await import('../app/api/coordinator/runtime/route')
})

beforeEach(() => {
  currentSession = makeHumanSession()
  activeWorkspaceId = WS_A
  deletionCalls = []
  cancelCalls = []
  deletionFailTransient = false
  deletionSoleAdmin = false
  deletionLastOwner = false
  deletionCancellable = true
  deletionDelayGate = null
  listBotCalls = []
  createBotCalls = []
  listBotsError = null
  createBotError = null
  createBotDelayGate = null
  credentialActors.length = 0
  removals.length = 0
  agentHistoryCalls = []
  agentHistoryError = null
  activeAgentCalls = []
  memberCheckCalls = []
  activeAgentsError = false
  activeGroupMember = true
  overviewCalls = []
  overviewError = null
  openBotCalls = []
  chatViewCalls = []
  chatUpdateCalls = []
  messagesError = null
  currentChatVersion = 'v1-abc'
  currentChatWorking = true
  currentChatFactoryFlow = undefined
  currentChatBodyFactoryFlow = undefined
  currentCoordinatorEnabled = true
  attentionBudgetCalls = []
  setAttentionCalls = []
  wakeCalls = []
  attentionError = false
  attentionEnabledState = true
})

// ---------------------------------------------------------------------------
// 1. app/api/account/deletion/route.ts
// ---------------------------------------------------------------------------

test('account/deletion: enforces Stripe validation, size bounds, query blocking, and X-Request-Id echo', async () => {
  const customId = 'trace_acct_del_01'
  const badBody = await accountDeletionRoute.POST(new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', [REQUEST_ID_HEADER]: customId },
    body: JSON.stringify({ email: 'owner@example.invalid', requestId: 'not-a-uuid' }),
  }))
  assert.equal(badBody.headers.get(REQUEST_ID_HEADER), customId)
  await assertStripeErrorEnvelope(badBody, 400, 'VALIDATION_ERROR', 'requestId', customId)
  assert.equal(deletionCalls.length, 0)

  const invalidReqId = await accountDeletionRoute.GET(new Request(`${ORIGIN}/api/account/deletion`, {
    headers: { [REQUEST_ID_HEADER]: 'invalid request id with spaces!' },
  }))
  assert.equal(invalidReqId.status, 404)
  assertStripeHeaders(invalidReqId)

  const extraField = await accountDeletionRoute.POST(new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.invalid', requestId: UUID_1, force: true }),
  }))
  await assertStripeErrorEnvelope(extraField, 400, 'VALIDATION_ERROR')

  const oversized = await accountDeletionRoute.POST(new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'a'.repeat(5_000), requestId: UUID_1 }),
  }))
  await assertStripeErrorEnvelope(oversized, 413, 'MESSAGE_TOO_LONG', 'body')

  const badQuery = await accountDeletionRoute.GET(new Request(`${ORIGIN}/api/account/deletion?receipt=${UUID_1}`))
  await assertStripeErrorEnvelope(badQuery, 400, 'VALIDATION_ERROR', 'query')

  const patRejected = await accountDeletionRoute.POST(new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: 'Bearer mkp_secret_pat', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.invalid', requestId: UUID_1 }),
  }))
  assert.equal(patRejected.status, 403)
  assertStripeHeaders(patRejected)
})

test('account/deletion POST & DELETE: stateless durable Postgres idempotency, UUID header/body mismatch 409, zero stale 409 lockout, and live DELETE', async () => {
  const makePost = (requestId: string, idemKey?: string) => new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      ...(idemKey !== undefined ? { [IDEMPOTENCY_KEY_HEADER]: idemKey } : {}),
    },
    body: JSON.stringify({ email: 'owner@example.invalid', requestId }),
  })

  // Malformed Idempotency-Key fails closed before hitting handler
  const malformedKey = await accountDeletionRoute.POST(makePost(UUID_1, '   '))
  await assertStripeErrorEnvelope(malformedKey, 400, 'VALIDATION_ERROR', IDEMPOTENCY_KEY_HEADER)
  assert.equal(deletionCalls.length, 0)

  // UUID Idempotency-Key that conflicts with body.requestId fails closed with 409 RESOURCE_CONFLICT
  const uuidConflict = await accountDeletionRoute.POST(makePost(UUID_1, UUID_2))
  await assertStripeErrorEnvelope(uuidConflict, 409, 'RESOURCE_CONFLICT', IDEMPOTENCY_KEY_HEADER)
  assert.equal(deletionCalls.length, 0)

  // Resolving a 409 soleAdmin blocker immediately succeeds on retry with the SAME Idempotency-Key (zero volatile RAM 409 caching)
  deletionSoleAdmin = true
  const blocked = await accountDeletionRoute.POST(makePost(UUID_1, UUID_1))
  assert.equal(blocked.status, 409)
  assert.deepEqual(await blocked.json(), { error: 'accountSoleAdmin', workspaces: ['Team A'] })
  assert.equal(blocked.headers.get(IDEMPOTENCY_KEY_HEADER), UUID_1)
  assert.equal(deletionCalls.length, 1)

  deletionSoleAdmin = false
  const resolved = await accountDeletionRoute.POST(makePost(UUID_1, UUID_1))
  assert.equal(resolved.status, 202)
  assert.equal(resolved.headers.get(IDEMPOTENCY_KEY_HEADER), UUID_1)
  assert.equal(deletionCalls.length, 2)
  assert.deepEqual(deletionCalls[1], ['user-1', 'owner@example.invalid', UUID_1])

  // Transient 503 failure never leaks internal details and retry reaches Postgres cleanly
  deletionFailTransient = true
  const transient = await accountDeletionRoute.POST(makePost(UUID_1, `idem-acct-${randomUUID()}`))
  assert.equal(transient.status, 503)
  assert.doesNotMatch(await transient.text(), /secret:\/\/db|postgres/)
  assert.equal(deletionCalls.length, 3)

  // DELETE is stateless (no Idempotency-Key echo / no RAM caching) and always reflects live cancel state
  deletionFailTransient = false
  const makeDelete = (receiptId: string) => new Request(`${ORIGIN}/api/account/deletion`, {
    method: 'DELETE',
    headers: { origin: ORIGIN, 'x-mikka-deletion-receipt': receiptId },
  })
  const delFirst = await accountDeletionRoute.DELETE(makeDelete(UUID_1))
  assert.equal(delFirst.status, 200)
  assert.deepEqual(await delFirst.json(), { cancelled: true })
  assert.equal(cancelCalls.length, 1)

  deletionCancellable = false
  const delSecond = await accountDeletionRoute.DELETE(makeDelete(UUID_1))
  assert.equal(delSecond.status, 409)
  assert.deepEqual(await delSecond.json(), { cancelled: false })
  assert.equal(cancelCalls.length, 2)
})

// ---------------------------------------------------------------------------
// 2. app/api/bots/route.ts
// ---------------------------------------------------------------------------

test('bots route: enforces auth, workspace PAT fencing, strict Zod schemas, size bounds, and error sanitization', async () => {
  currentSession = null
  const unauth = await botsRoute.GET(new Request(`${ORIGIN}/api/bots`))
  assert.equal(unauth.status, 401)
  assertStripeHeaders(unauth)

  currentSession = makePatSession(WS_A)
  const patMismatch = await botsRoute.GET(new Request(`${ORIGIN}/api/bots?workspaceId=${WS_B}`))
  assert.equal(patMismatch.status, 403)
  assert.equal(listBotCalls.length, 0)

  currentSession = makeHumanSession()
  const badQuery = await botsRoute.GET(new Request(`${ORIGIN}/api/bots?workspaceId=not-a-uuid`))
  await assertStripeErrorEnvelope(badQuery, 400, 'VALIDATION_ERROR', 'workspaceId')

  const extraQuery = await botsRoute.GET(new Request(`${ORIGIN}/api/bots?ownerId=other`))
  await assertStripeErrorEnvelope(extraQuery, 400, 'VALIDATION_ERROR', 'ownerId')

  const listed = await botsRoute.GET(new Request(`${ORIGIN}/api/bots?workspaceId=${WS_A}`))
  assert.equal(listed.status, 200)
  assertStripeHeaders(listed)
  assert.equal(listed.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await listed.json(), [{ id: BOT_1, name: 'Scout', ownerId: 'user-1', workspaceId: WS_A }])

  // Cross-origin POST rejected before handler
  const crossOrigin = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId: UUID_1, name: 'Scout' }),
  }))
  assert.equal(crossOrigin.status, 403)
  assert.equal(createBotCalls.length, 0)

  // Client-supplied ownerId rejected by strict createBotSchema
  const badBody = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId: UUID_1, name: 'Scout', ownerId: 'attacker' }),
  }))
  await assertStripeErrorEnvelope(badBody, 400, 'VALIDATION_ERROR')
  assert.equal(createBotCalls.length, 0)

  // Oversized payload > 16 KiB returns 413 MESSAGE_TOO_LONG
  const oversized = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(20_000) }),
  }))
  await assertStripeErrorEnvelope(oversized, 413, 'MESSAGE_TOO_LONG', 'body')

  // Provider error never leaks credentials/stack
  createBotError = new Error('GET https://api.e2b.app/x?api_key=super_secret_token failed')
  const failed = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId: UUID_1, name: 'Scout' }),
  }))
  const failedBody = await assertStripeErrorEnvelope(failed, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(failedBody).includes('super_secret_token'), false)

  // ActionFailureError duplicate name maps to 409 RESOURCE_CONFLICT
  createBotError = new ActionFailureError('botDuplicateName')
  const duplicate = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId: UUID_1, name: 'Scout' }),
  }))
  await assertStripeErrorEnvelope(duplicate, 409, 'RESOURCE_CONFLICT')

  // E2BKeyError maps to 503 UPSTREAM_UNAVAILABLE without leaking private details
  createBotError = new MockE2BKeyError('e2b_key_missing', 'internal-key-path')
  const keyMissing = await botsRoute.POST(new Request(`${ORIGIN}/api/bots`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ environmentId: UUID_1, name: 'Scout' }),
  }))
  const keyMissingErr = await assertStripeErrorEnvelope(keyMissing, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(keyMissingErr).includes('internal-key-path'), false)
})

test('bots POST: stateless durable Postgres Idempotency-Key (scoped deterministic UUID, tenant isolation, Postgres 409 conflict, zero RAM cache)', async () => {
  const key = `idem-bot-${randomUUID()}`
  const makePost = (payload: Record<string, unknown>, ws = WS_A) => new Request(`${ORIGIN}/api/bots?workspaceId=${ws}`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', [IDEMPOTENCY_KEY_HEADER]: key },
    body: JSON.stringify({ environmentId: UUID_1, ...payload }),
  })

  const first = await botsRoute.POST(makePost({ name: ' Atlas ', visibility: 'private' }))
  assert.equal(first.status, 201)
  assert.equal(first.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  const created = await first.json() as { id: string; name: string; ownerId: string; workspaceId: string }
  assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.equal(created.name, 'Atlas')
  assert.equal(createBotCalls.length, 1)
  assert.deepEqual(createBotCalls[0], [{ userId: 'user-1', workspaceId: WS_A }, 'Atlas', { id: created.id, environmentId: UUID_1, visibility: 'private' }])

  // Retry hits durable Postgres store with the EXACT same deterministic scoped UUID (zero volatile RAM cache)
  const retry = await botsRoute.POST(makePost({ name: 'Atlas', visibility: 'private' }))
  assert.equal(retry.status, 201)
  assert.equal(retry.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  assert.deepEqual(await retry.json(), created)
  assert.equal(createBotCalls.length, 2)
  assert.equal((createBotCalls[1][2] as { id?: string }).id, created.id)

  // Durable Postgres conflict (ComputerError 409 from createOwnedBot submissionConflict) maps to 409 RESOURCE_CONFLICT
  createBotError = new MockComputerError(409, 'Bot request changed')
  const dbConflict = await botsRoute.POST(makePost({ name: 'Different', visibility: 'private' }))
  await assertStripeErrorEnvelope(dbConflict, 409, 'RESOURCE_CONFLICT')
  createBotError = null

  // Different workspace or different user with same Idempotency-Key produces distinct scoped UUID (zero cross-tenant collision)
  const otherWs = await botsRoute.POST(makePost({ name: 'Atlas', visibility: 'private' }, WS_B))
  assert.equal(otherWs.status, 201)
  const createdOtherWs = await otherWs.json() as { id: string }
  assert.notEqual(createdOtherWs.id, created.id)

  currentSession = makeHumanSession('user-2', 'second@example.invalid')
  const otherUser = await botsRoute.POST(makePost({ name: 'Atlas', visibility: 'private' }, WS_A))
  assert.equal(otherUser.status, 201)
  const createdOtherUser = await otherUser.json() as { id: string }
  assert.notEqual(createdOtherUser.id, created.id)
  assert.notEqual(createdOtherUser.id, createdOtherWs.id)
})

// ---------------------------------------------------------------------------
// 3. app/api/credentials/route.ts
// ---------------------------------------------------------------------------

test('credentials route: enforces auth, CSRF, HTTPS origin validation, query blocking, and secret-free Idempotency-Key', async () => {
  currentSession = null
  const unauthGet = await credentialsRoute.GET(new Request(`${ORIGIN}/api/credentials`))
  assert.equal(unauthGet.status, 401)
  assert.deepEqual(await unauthGet.json(), { error: 'credential_auth_required' })
  assertStripeHeaders(unauthGet)

  currentSession = makeHumanSession()
  const queryLeak = await credentialsRoute.GET(new Request(`${ORIGIN}/api/credentials?username=secret-user`))
  await assertStripeErrorEnvelope(queryLeak, 400, 'VALIDATION_ERROR', 'query')
  assert.equal(credentialActors.length, 0)

  const okGet = await credentialsRoute.GET(new Request(`${ORIGIN}/api/credentials`))
  assert.equal(okGet.status, 200)
  assertStripeHeaders(okGet)
  assert.equal(credentialActors.length, 1)

  // DELETE rejects non-HTTPS origin, credentials-in-URL, and extra password field
  const httpOrigin = await credentialsRoute.DELETE(new Request(`${ORIGIN}/api/credentials`, {
    method: 'DELETE',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-mikka-credential': '1' },
    body: JSON.stringify({ origin: 'http://insecure.example', username: 'alice' }),
  }))
  await assertStripeErrorEnvelope(httpOrigin, 400, 'VALIDATION_ERROR', 'origin')

  const extraPassword = await credentialsRoute.DELETE(new Request(`${ORIGIN}/api/credentials`, {
    method: 'DELETE',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-mikka-credential': '1' },
    body: JSON.stringify({ origin: 'https://github.com', username: 'alice', password: 'do-not-accept' }),
  }))
  await assertStripeErrorEnvelope(extraPassword, 400, 'VALIDATION_ERROR')

  // Missing x-mikka-credential header fails closed with 403 credential_csrf_rejected
  const missingCsrf = await credentialsRoute.DELETE(new Request(`${ORIGIN}/api/credentials`, {
    method: 'DELETE',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'https://github.com', username: 'alice' }),
  }))
  assert.equal(missingCsrf.status, 403)
  assert.deepEqual(await missingCsrf.json(), { error: 'credential_csrf_rejected' })

  // Non-JSON content-type fails closed with 415
  const nonJson = await credentialsRoute.DELETE(new Request(`${ORIGIN}/api/credentials`, {
    method: 'DELETE',
    headers: { origin: ORIGIN, 'content-type': 'text/plain', 'x-mikka-credential': '1' },
    body: JSON.stringify({ origin: 'https://github.com', username: 'alice' }),
  }))
  assert.equal(nonJson.status, 415)
  assert.deepEqual(await nonJson.json(), { error: 'credential_json_required' })

  // Stateless naturally idempotent DELETE: always executes full credentialActor checks (never short-circuits re-saved credentials in RAM)
  const key = `idem-cred-${randomUUID()}`
  const makeDelete = (origin: string, username: string, idemKey = key) => {
    const body = JSON.stringify({ origin, username })
    return new Request(`${ORIGIN}/api/credentials`, {
      method: 'DELETE',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'x-mikka-credential': '1',
        [IDEMPOTENCY_KEY_HEADER]: idemKey,
      },
      body,
    })
  }

  const badIdem = await credentialsRoute.DELETE(makeDelete('https://github.com', 'alice', '   '))
  await assertStripeErrorEnvelope(badIdem, 400, 'VALIDATION_ERROR', IDEMPOTENCY_KEY_HEADER)

  assert.equal(credentialActors.length, 1)
  const oversized = await credentialsRoute.DELETE(makeDelete('https://example.test', 'x'.repeat(12_288)))
  await assertStripeErrorEnvelope(oversized, 413, 'MESSAGE_TOO_LONG', 'body')
  assert.equal(credentialActors.length, 1)
  // IDNA expands these inputs only after the raw body has passed validation.
  const longOrigin = await credentialsRoute.DELETE(makeDelete('https://' + 'é.'.repeat(300) + 'example', 'alice'))
  assert.equal(longOrigin.status, 400)
  assert.deepEqual(await longOrigin.json(), { error: 'credential_submission_invalid' })
  const large = await credentialsRoute.DELETE(makeDelete('https://' + 'é.'.repeat(100) + 'example', '文'.repeat(3900)))
  assert.equal(large.status, 413)
  assert.deepEqual(await large.json(), { error: 'credential_body_too_large' })
  assert.equal(credentialActors.length, 3)
  assert.equal(removals.length, 0)

  credentialActors.length = 0
  const firstDel = await credentialsRoute.DELETE(makeDelete('https://github.com/login', 'alice-secret-user'))
  assert.equal(firstDel.status, 200)
  assert.equal(firstDel.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  assert.deepEqual(await firstDel.json(), { status: 'revoked' })
  assert.deepEqual(credentialActors, ['user-1'])
  assert.deepEqual(removals[0], { origin: 'https://github.com', username: 'alice-secret-user' })

  // A retry must resolve the actor and revoke again, even if the login was re-saved.
  const secondDel = await credentialsRoute.DELETE(makeDelete('https://github.com', 'alice-secret-user'))
  assert.equal(secondDel.status, 200)
  assert.equal(secondDel.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  assert.deepEqual(await secondDel.json(), { status: 'revoked' })
  assert.equal(credentialActors.length, 2)
  assert.equal(removals.length, 2)
})

// ---------------------------------------------------------------------------
// 4. app/api/agent/sessions/route.ts
// ---------------------------------------------------------------------------

test('agent/sessions GET: strict Zod query validation, canonical Stripe errors, and zero DB error leakage', async () => {
  const emptyId = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions?sessionId=`))
  await assertStripeErrorEnvelope(emptyId, 400, 'VALIDATION_ERROR', 'sessionId')
  assert.equal(agentHistoryCalls.length, 0)

  const dupId = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions?sessionId=${UUID_1}&sessionId=${UUID_2}`))
  await assertStripeErrorEnvelope(dupId, 400, 'VALIDATION_ERROR', 'sessionId')

  const badNew = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions?new=yes`))
  await assertStripeErrorEnvelope(badNew, 400, 'VALIDATION_ERROR', 'new')
  assert.equal(agentHistoryCalls.length, 0)

  const ok = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions?sessionId=${UUID_1}&new=0&userId=attacker`))
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok)
  assert.deepEqual(agentHistoryCalls, [['user-1', UUID_1, false]])

  agentHistoryError = new MockAgentStoreError('Conversation not found', 404)
  const missing = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions?sessionId=${UUID_1}`))
  await assertStripeErrorEnvelope(missing, 404, 'RESOURCE_NOT_FOUND')

  agentHistoryError = new Error('FATAL: password authentication failed for user postgres')
  const dbDown = await agentSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions`))
  const err = await assertStripeErrorEnvelope(dbDown, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(err).includes('postgres'), false)
})

// ---------------------------------------------------------------------------
// 5. app/api/agent/sessions/active/route.ts
// ---------------------------------------------------------------------------

test('agent/sessions/active GET: strict query validation, anti-enumeration 404, PAT scoping, and Stripe envelopes', async () => {
  const extraParam = await activeSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions/active?conversation=${GROUP_1}&extra=1`))
  await assertStripeErrorEnvelope(extraParam, 400, 'VALIDATION_ERROR', 'extra')
  assert.equal(activeAgentCalls.length, 0)

  const malformedGroup = await activeSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions/active?conversation=not-a-uuid`))
  await assertStripeErrorEnvelope(malformedGroup, 404, 'RESOURCE_NOT_FOUND')
  assert.equal(memberCheckCalls.length, 0)

  activeGroupMember = false
  const nonMember = await activeSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions/active?conversation=${GROUP_1}`))
  await assertStripeErrorEnvelope(nonMember, 404, 'RESOURCE_NOT_FOUND')

  activeGroupMember = true
  currentSession = makePatSession(WS_A)
  const scoped = await activeSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions/active?conversation=${GROUP_1}`))
  assert.equal(scoped.status, 200)
  assertStripeHeaders(scoped)
  const body = await scoped.json() as { agents: Array<{ id: string }>; polledAt: string }
  assert.equal(body.agents[0].id, BOT_1)
  assert.ok(Date.parse(body.polledAt))
  assert.deepEqual(memberCheckCalls.at(-1), [GROUP_1, 'user-1', WS_A])
  assert.deepEqual(activeAgentCalls.at(-1), ['user-1', WS_A, GROUP_1])

  activeAgentsError = true
  const dbErr = await activeSessionsRoute.GET(new Request(`${ORIGIN}/api/agent/sessions/active`))
  const err = await assertStripeErrorEnvelope(dbErr, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(err).includes('db-secret-connection-error'), false)
})

// ---------------------------------------------------------------------------
// 6. app/api/coordinator/overview/route.ts
// ---------------------------------------------------------------------------

test('coordinator/overview GET: closes empty/duplicate workspaceId, validates query params, normalizes UUID, and sanitizes errors', async () => {
  for (const query of ['?workspaceId=', `?workspaceId=${WS_A}&workspaceId=${WS_B}`, '?workspaceId=bad']) {
    const res = await coordinatorOverviewRoute.GET(new Request(`${ORIGIN}/api/coordinator/overview${query}`))
    assert.equal(res.status, 403, `expected 403 for ${query}`)
    assertStripeHeaders(res)
  }
  assert.equal(overviewCalls.length, 0)

  const unexpectedParam = await coordinatorOverviewRoute.GET(new Request(`${ORIGIN}/api/coordinator/overview?limit=999`))
  await assertStripeErrorEnvelope(unexpectedParam, 400, 'VALIDATION_ERROR', 'limit')
  assert.equal(overviewCalls.length, 0)

  const upperWs = WS_A.toUpperCase()
  const ok = await coordinatorOverviewRoute.GET(new Request(`${ORIGIN}/api/coordinator/overview?workspaceId=${upperWs}`))
  assert.equal(ok.status, 200)
  assertStripeHeaders(ok)
  assert.equal(ok.headers.get('x-mikka-viewer'), 'user-1')
  assert.ok(ok.headers.get('x-mikka-observed-at'))
  assert.deepEqual(overviewCalls, [['user-1', WS_A]])

  overviewError = new Error('pg-internal-secret-detail')
  const failed = await coordinatorOverviewRoute.GET(new Request(`${ORIGIN}/api/coordinator/overview`))
  const err = await assertStripeErrorEnvelope(failed, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(err).includes('pg-internal-secret-detail'), false)
})

// ---------------------------------------------------------------------------
// 7. app/api/coordinator/messages/route.ts
// ---------------------------------------------------------------------------

test('coordinator/messages GET & POST: fail-fast cursor validation before DB, ETag 304, known unchanged, error boundaries, and retired POST 410', async () => {
  // Invalid/partial cursor params fail fast BEFORE openChatBotId is ever called
  for (const [query, expectedParam] of [
    ['?after=', 'after'],
    ['?after=1', 'cursor'],
    ['?cursor=1', 'after'],
    ['?after=1&cursor=2&prefix=not-hex', 'prefix'],
    ['?after=1&cursor=2&prefix=' + PREFIX_HEX + '&extra=1', 'extra'],
    ['?known=', 'known'],
    ['?known=bad%0Aheader', 'known'],
  ] as const) {
    const res = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages${query}`))
    await assertStripeErrorEnvelope(res, 400, 'VALIDATION_ERROR', expectedParam)
  }
  assert.equal(openBotCalls.length, 0)

  // Full view returns ETag, Vary, Cache-Control, and Stripe headers
  currentChatFactoryFlow = { stage: 'triage', stages: ['triage'], workStatus: 'working' }
  const full = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages`))
  assert.equal(full.status, 200)
  assertStripeHeaders(full)
  const etag = full.headers.get('etag')
  assert.ok(etag)
  assert.equal(full.headers.get('vary'), 'Cookie, Authorization')
  assert.deepEqual((await full.json()).factoryFlow, currentChatFactoryFlow)
  assert.equal(chatViewCalls.length, 1)

  // If-None-Match returns 304 without loading messages
  const notModified = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages`, {
    headers: { 'if-none-match': `W/${etag}` },
  }))
  assert.equal(notModified.status, 304)
  assertStripeHeaders(notModified)
  assert.equal(chatViewCalls.length, 1)

  // ?known=<currentVersion> returns unchanged with coherent factoryFlow without loading messages
  const unchanged = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages?known=${currentChatVersion}`))
  assert.equal(unchanged.status, 200)
  const unchangedBody = await unchanged.json() as { unchanged: boolean; factoryFlow?: unknown }
  assert.equal(unchangedBody.unchanged, true)
  assert.deepEqual(unchangedBody.factoryFlow, currentChatFactoryFlow)
  assert.equal(chatViewCalls.length, 1)

  // Changing factoryFlow (e.g. turn completes) rotates ETag so stale 304 is never served
  currentChatWorking = false
  currentChatFactoryFlow = { stage: 'completed', stages: ['triage', 'completed'], completion: 'answered', workStatus: 'done' }
  const completedRes = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages?known=${currentChatVersion}`, {
    headers: { 'if-none-match': etag },
  }))
  assert.equal(completedRes.status, 200)
  assert.notEqual(completedRes.headers.get('etag'), etag)
  assert.deepEqual((await completedRes.json()).factoryFlow, currentChatFactoryFlow)

  // Valid cursor triad invokes chatUpdate
  const delta = await coordinatorMessagesRoute.GET(
    new Request(`${ORIGIN}/api/coordinator/messages?after=1&cursor=2&prefix=${PREFIX_HEX}`),
  )
  assert.equal(delta.status, 200)
  assert.deepEqual((await delta.json()).factoryFlow, currentChatFactoryFlow)
  assert.equal(chatUpdateCalls.length, 1)

  // The conditional read was for the previous turn. Body, live state and validators all come from the later snapshot.
  currentChatFactoryFlow = undefined
  currentChatBodyFactoryFlow = { stage: 'triage', stages: ['triage'], workStatus: 'working' }
  const racedRes = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages?known=previous`))
  assert.equal(racedRes.status, 200)
  const racedBody = await racedRes.json() as Record<string, unknown>
  assert.deepEqual(racedBody.factoryFlow, currentChatBodyFactoryFlow)
  assert.equal(racedBody.working, true)
  assert.equal(racedBody.version, 'v2-new')
  const newTag = racedRes.headers.get('etag')
  assert.ok(newTag && newTag !== etag)
  currentChatFactoryFlow = currentChatBodyFactoryFlow
  currentChatVersion = 'v2-new'
  currentChatWorking = true
  const stable = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages`, { headers: { 'If-None-Match': newTag } }))
  assert.equal(stable.status, 304)
  currentChatBodyFactoryFlow = null
  const idle = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages?known=earlier&after=1&cursor=2&prefix=${PREFIX_HEX}`))
  const idleBody = await idle.json()
  assert.equal('factoryFlow' in idleBody, false)
  assert.equal(idleBody.working, false)
  assert.notEqual(idle.headers.get('etag'), newTag)
  currentChatBodyFactoryFlow = undefined

  // Error boundaries map cleanly without leaking secrets
  messagesError = Object.assign(new Error('workspaceAccessDenied'), { code: 'workspaceAccessDenied' })
  const denied = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages`))
  await assertStripeErrorEnvelope(denied, 403, 'WORKSPACE_ACCESS_DENIED')

  messagesError = new Error('secret-database-credentials')
  const down = await coordinatorMessagesRoute.GET(new Request(`${ORIGIN}/api/coordinator/messages`))
  const downErr = await assertStripeErrorEnvelope(down, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(downErr).includes('secret-database-credentials'), false)

  // Retired POST stays public 410 without reading body
  currentSession = null
  const retiredReq = new Request(`${ORIGIN}/api/coordinator/messages`, { method: 'POST', body: JSON.stringify({ text: 'hi' }) })
  const retired = await coordinatorMessagesRoute.POST(retiredReq)
  assert.equal(retired.status, 410)
  assertStripeHeaders(retired)
  assert.equal(retired.headers.get('cache-control'), 'no-store')
  assert.equal(retiredReq.bodyUsed, false)
  assert.deepEqual(await retired.json(), { error: 'coordinatorSendRetired' })
})

// ---------------------------------------------------------------------------
// 8. app/api/coordinator/attention/route.ts
// ---------------------------------------------------------------------------

test('coordinator/attention GET & PUT: strict Zod schema, origin check, error sanitization, and stateless naturally idempotent PUT', async () => {
  const badGet = await coordinatorAttentionRoute.GET(new Request(`${ORIGIN}/api/coordinator/attention?extra=1`))
  await assertStripeErrorEnvelope(badGet, 400, 'VALIDATION_ERROR', 'extra')

  const okGet = await coordinatorAttentionRoute.GET(new Request(`${ORIGIN}/api/coordinator/attention`))
  assert.equal(okGet.status, 200)
  assertStripeHeaders(okGet)
  assert.equal((await okGet.json()).enabled, true)

  // Missing Origin on PUT fails closed with 403
  const missingOrigin = await coordinatorAttentionRoute.PUT(new Request(`${ORIGIN}/api/coordinator/attention`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  }))
  await assertStripeErrorEnvelope(missingOrigin, 403, 'WORKSPACE_ACCESS_DENIED')

  // Strict schema rejects extra keys and non-boolean enabled
  const strictBad = await coordinatorAttentionRoute.PUT(new Request(`${ORIGIN}/api/coordinator/attention`, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, extra: 'nope' }),
  }))
  await assertStripeErrorEnvelope(strictBad, 400, 'VALIDATION_ERROR')

  // Malformed Idempotency-Key fails closed before hitting store
  const badIdem = await coordinatorAttentionRoute.PUT(new Request(`${ORIGIN}/api/coordinator/attention`, {
    method: 'PUT',
    headers: { origin: ORIGIN, 'content-type': 'application/json', [IDEMPOTENCY_KEY_HEADER]: 'k'.repeat(256) },
    body: JSON.stringify({ enabled: true }),
  }))
  await assertStripeErrorEnvelope(badIdem, 400, 'VALIDATION_ERROR', IDEMPOTENCY_KEY_HEADER)

  // Stateless naturally idempotent PUT: true (K) -> false -> true (K) always applies live state without stale RAM replay
  const key = `idem-attn-${randomUUID()}`
  const makePut = (enabled: boolean, idemKey?: string) => new Request(`${ORIGIN}/api/coordinator/attention`, {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      ...(idemKey ? { [IDEMPOTENCY_KEY_HEADER]: idemKey } : {}),
    },
    body: JSON.stringify({ enabled }),
  })

  const first = await coordinatorAttentionRoute.PUT(makePut(true, key))
  assert.equal(first.status, 200)
  assert.equal(first.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  assert.equal((await first.json()).enabled, true)
  assert.equal(setAttentionCalls.length, 1)
  assert.equal(wakeCalls.length, 1)

  const toggledOff = await coordinatorAttentionRoute.PUT(makePut(false))
  assert.equal(toggledOff.status, 200)
  assert.equal((await toggledOff.json()).enabled, false)
  assert.equal(attentionEnabledState, false)

  const reEnabled = await coordinatorAttentionRoute.PUT(makePut(true, key))
  assert.equal(reEnabled.status, 200)
  assert.equal(reEnabled.headers.get(IDEMPOTENCY_KEY_HEADER), key)
  assert.equal((await reEnabled.json()).enabled, true)
  assert.equal(attentionEnabledState, true)
  assert.equal(setAttentionCalls.length, 3)

  // DB failure returns sanitized 503 and subsequent retry succeeds
  attentionError = true
  const failed = await coordinatorAttentionRoute.PUT(makePut(false, `idem-attn-retry-${randomUUID()}`))
  const failedErr = await assertStripeErrorEnvelope(failed, 503, 'UPSTREAM_UNAVAILABLE')
  assert.equal(JSON.stringify(failedErr).includes('secret-db-password-leak'), false)

  attentionError = false
  const recovered = await coordinatorAttentionRoute.PUT(makePut(false, `idem-attn-retry-${randomUUID()}`))
  assert.equal(recovered.status, 200)
  assert.equal((await recovered.json()).enabled, false)
})

// ---------------------------------------------------------------------------
// 9. app/api/coordinator/runtime/route.ts
// ---------------------------------------------------------------------------

test('coordinator/runtime GET & PUT: strict query validation, write origin protection, and retired PUT never consumes body', async () => {
  const badQuery = await coordinatorRuntimeRoute.GET(new Request(`${ORIGIN}/api/coordinator/runtime?harness=codex`))
  await assertStripeErrorEnvelope(badQuery, 400, 'VALIDATION_ERROR', 'harness')

  const discovered = await coordinatorRuntimeRoute.GET(new Request(`${ORIGIN}/api/coordinator/runtime`))
  assert.equal(discovered.status, 200)
  assertStripeHeaders(discovered)
  assert.deepEqual(await discovered.json(), { available: false, runtime: { harness: 'ai_sdk' } })

  const crossOriginPut = await coordinatorRuntimeRoute.PUT(new Request(`${ORIGIN}/api/coordinator/runtime`, {
    method: 'PUT',
    headers: { origin: 'https://evil.example' },
    body: JSON.stringify({ harness: 'codex' }),
  }))
  assert.equal(crossOriginPut.status, 403)
  assertStripeHeaders(crossOriginPut)

  const badPutQuery = await coordinatorRuntimeRoute.PUT(new Request(`${ORIGIN}/api/coordinator/runtime?harness=codex`, {
    method: 'PUT',
    headers: { origin: ORIGIN },
    body: JSON.stringify({ harness: 'codex' }),
  }))
  await assertStripeErrorEnvelope(badPutQuery, 400, 'VALIDATION_ERROR', 'harness')

  const mutation = new Request(`${ORIGIN}/api/coordinator/runtime`, {
    method: 'PUT',
    headers: { origin: ORIGIN },
    body: JSON.stringify({ harness: 'codex', deviceId: 'owned-device' }),
  })
  const retired = await coordinatorRuntimeRoute.PUT(mutation)
  assert.equal(retired.status, 404)
  assertStripeHeaders(retired)
  assert.equal(retired.headers.get(IDEMPOTENCY_KEY_HEADER), null)
  assert.equal(retired.headers.get('cache-control'), 'private, no-store')
  assert.equal(mutation.bodyUsed, false, 'retired runtime PUT must never read or parse the request body')
  assert.deepEqual(await retired.json(), { error: 'notEnabled' })
})
