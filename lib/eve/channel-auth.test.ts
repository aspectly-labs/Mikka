import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { eveChannel } from 'eve/channels/eve'
import type { RouteHandlerArgs, HttpRouteDefinition } from 'eve/channels'
import { conversationAddress, eveModelIssuer, evePlanIssuer, scopeAuth, scopeFromAuth } from './scope'
import { internalEveAuthorization } from './auth'
import { ActionFailureError } from '../action-error'

const botId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'
const sessionId = 'wrun_fixture'
const goalId = '33333333-3333-4333-8333-333333333333'
const operationId = '44444444-4444-4444-8444-444444444444'
let sessionReads = 0
let revoked = false
let sendFails = false
let refusalReason: string | undefined
let refusal: 'messageRequired' | 'validationGeneric' | 'referenceBroken' | 'threadReplaced' | 'threadModelUnavailable' | undefined
let savedPlanReceipt: { sessionId: string; deliveryId: string } | undefined
let scopeReadFailure: Error | undefined
let taskWorkspaceError: Error | undefined
let botExists = true
let eventQueries = 0
let pauseAuthentication: Promise<void> | undefined
let forwarded: Request
let nativeAuth: (request: Request) => unknown
const admittedSessions: (string | undefined)[] = []
const sentKeys: (string | undefined)[] = []
const sentAuth: NonNullable<Parameters<typeof scopeFromAuth>[0]>[] = []
const admittedOwners: string[] = []

mock.module('eve/channels/eve', { namedExports: {
  eveChannel(config: Parameters<typeof eveChannel>[0]) {
    nativeAuth = config.auth as typeof nativeAuth
    return eveChannel(config)
  },
} })
mock.module(new URL('../api-auth.ts', import.meta.url).href, { namedExports: { async getApiSession({ headers }: { headers: Headers }) {
    sessionReads++
    await pauseAuthentication
    if (revoked) return null
    const bearer = headers.get('authorization')
    const owner = headers.get('cookie')?.replace('owner=', '') ?? (bearer === 'Bearer alice' ? 'alice' : bearer === 'Bearer bob' ? 'bob' : undefined)
    return owner ? { user: { id: owner }, session: { id: 'human-' + owner } } : null
  } } })
mock.module(new URL('./auth-bot.ts', import.meta.url).href, { namedExports: {
  resolveEveRequestBot: async (_request: Request, _session: unknown, expectedWorkspaceId?: string) =>
    expectedWorkspaceId && expectedWorkspaceId !== workspaceId ? null : { botId, workspaceId },
} })
mock.module(new URL('../task-workspace.ts', import.meta.url).href, { namedExports: {
  requireTaskWorkspace: async () => {
    if (taskWorkspaceError) throw taskWorkspaceError
    return { id: workspaceId }
  },
} })
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { pool: {
  async query(sql: string, values: string[]) {
    if (sql.includes('FROM coordinator_events')) {
      eventQueries++
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('FROM bots')) {
      return { rowCount: botExists ? 1 : 0, rows: [] }
    }
    if (scopeReadFailure && sql.includes('FROM eve_sessions')) throw scopeReadFailure
    const matches = sql.includes('FROM eve_sessions')
      ? values[0] === sessionId && values[1] === 'alice' && values[2] === botId && values[3] === workspaceId && values[4] === 'web'
      : true
    return { rowCount: matches ? 1 : 0, rows: [] }
  },
} } })
mock.module(new URL('./submission.ts', import.meta.url).href, { namedExports: {
  async acceptEveMessage(scope: { ownerId: string }, message: unknown, context: { expectedModelId?: string } | undefined, request: Request, _policy: unknown, id?: string) {
    if (refusal) throw new ActionFailureError(refusal, refusalReason ? { reason: refusalReason } : undefined)
    forwarded = request
    admittedOwners.push(scope.ownerId)
    admittedSessions.push(id)
    return { eventId: 'fixture-event', context: [], expectedModelId: context?.expectedModelId, planMode: message === '/plan Compare options', planReceipt: savedPlanReceipt }
  },
  commitEveIngress: async () => {},
} })
mock.module(new URL('../credentials/chat-guard.ts', import.meta.url).href, { namedExports: { credentialChatFingerprints: async () => [] } })
mock.module(new URL('./stream-mask.ts', import.meta.url).href, { namedExports: { maskEveStream: () => new TransformStream() } })
let goalBlocked = false
mock.module(new URL('./goal-store.ts', import.meta.url).href, { namedExports: {
  recordEveGoalControl: async () => ({
    goal: { id: goalId, objective: 'Finish the fixture', generation: 2, status: goalBlocked ? 'blocked' : 'starting' },
    cancelTurnId: null,
    resume: goalBlocked ? null : { kind: 'resume', goalId, generation: 2, operationId },
  }),
  blockUnstartedEveGoal: async () => { goalBlocked = true },
} })

const { mikkaEveChannel } = await import('./channel')
const routes = mikkaEveChannel().routes
const route = (method: string, path: string) => routes.find(value => value.transport !== 'websocket' && value.method === method && value.path === path) as HttpRouteDefinition
const args = {
  params: { sessionId },
  from: () => ({ create: async () => ({ session: { id: sessionId } }) }),
  attachSession: () => ({
    id: sessionId,
    async send(_message: unknown, options: { auth: (typeof sentAuth)[number], idempotencyKey?: string }) {
      if (sendFails) throw new Error('fixture admission failure')
      sentAuth.push(options.auth)
      sentKeys.push(options.idempotencyKey)
      return { sessionId, deliveryId: 'fixture-delivery' }
    },
    getLineStream: async () => new ReadableStream({ start(controller) { controller.close() } }),
  }),
} as unknown as RouteHandlerArgs
const sendRoute = route('POST', '/eve/v1/session/:sessionId')
function request(path = sessionId, headers: Record<string, string> = {}, message = 'Hello') {
  return new Request('https://app.test/eve/v1/session/' + path, {
    method: 'POST', headers: { origin: 'https://app.test', cookie: 'owner=alice', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ message }),
  })
}

beforeEach(() => {
  savedPlanReceipt = undefined
  mock.property(process, 'env', { ...process.env, MIKKA_API_INGRESS: '', MIKKA_EVE_HOST: '', BETTER_AUTH_URL: 'https://app.test', BETTER_AUTH_SECRET: 'synthetic-channel-auth-host-key-32chars' })
  sessionReads = 0
  revoked = sendFails = false
  refusal = undefined
  refusalReason = undefined
  scopeReadFailure = undefined
  taskWorkspaceError = undefined
  botExists = true
  eventQueries = 0
  pauseAuthentication = undefined
  admittedOwners.length = 0
  admittedSessions.length = 0
  sentAuth.length = 0
  sentKeys.length = 0
})

test('native submission rejects oversized or malformed bodies before delivery', async () => {
  for (const current of [sendRoute, route('POST', '/eve/v1/session')]) {
    const oversized = request(sessionId, { 'content-length': String(4 * 1024 * 1024) })
    const response = await current.handler(oversized, args)
    assert.equal(response.status, 413)
    const malformed = new Request(oversized.url, {
      method: 'POST', headers: { origin: 'https://app.test', cookie: 'owner=alice', 'content-type': 'application/json' }, body: '{',
    })
    assert.equal((await current.handler(malformed, args)).status, 400)
    assert.deepEqual(admittedOwners, [])
  }
  // HTTP bridges can expose the body of a native sessions.create as an empty stream.
  const create = route('POST', '/eve/v1/session')
  const emptyBody = new Request('https://app.test/eve/v1/session', {
    method: 'POST', headers: { origin: 'https://app.test', cookie: 'owner=alice' }, body: '',
  })
  assert.ok(emptyBody.body)
  const response = await create.handler(emptyBody, args)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, sessionId })
  assert.deepEqual(admittedOwners, [])
})

test('an authenticated send cannot use captured expectations to start another owner or Workspace session', async () => {
  const create = route('POST', '/eve/v1/session')
  const neverCreate = { ...args, from() { assert.fail('a stale selection must not create a session') } }
  for (const clientContext of [{ expectedOwnerId: 'bob' }, { expectedWorkspaceId: '33333333-3333-4333-8333-333333333333' }]) {
    const response = await create.handler(new Request('https://app.test/eve/v1/session', {
      method: 'POST', headers: { origin: 'https://app.test', cookie: 'owner=alice', 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Hello', clientContext }),
    }), neverCreate)
    assert.equal(response.status, 401)
    assert.deepEqual(admittedOwners, [])
  }
})

test('a hosted Bot opens its native address without importing messages from the display transcript', async () => {
  const scope = { ownerId: 'alice', workspaceId, botId, surface: 'web' as const }
  const create = mock.fn(async (_options: unknown) => ({ session: { id: sessionId } }))
  const from = mock.fn((_address: string) => ({ create }))
  const hosted = { ...args, from } as unknown as RouteHandlerArgs
  const response = await route('POST', '/eve/v1/session').handler(request('', {}, 'Continue here'), hosted)
  assert.equal(response.status, 202)
  assert.deepEqual(from.mock.calls.map(call => call.arguments), [[conversationAddress(scope)]])
  assert.deepEqual(create.mock.calls.map(call => call.arguments), [[{ auth: scopeAuth(scope) }]])
})

test('native existing and create-message routes authenticate once and forward the same key as event recovery', async () => {
  for (const current of [sendRoute, route('POST', '/eve/v1/session')]) {
    sessionReads = 0
    const submissionId = 'AAAA3333-3333-4333-8333-333333333333'
    const response = await current.handler(request(sessionId, { 'x-mikka-submission-id': submissionId }), args)
    assert.equal(response.status, 202)
    assert.equal(sessionReads, 1)
    assert.equal(admittedSessions.at(-1), sessionId)
    assert.equal(sentKeys.at(-1), submissionId.toLowerCase())
    assert.equal(forwarded.headers.get('cookie'), 'owner=alice')
    assert.deepEqual(admittedOwners.at(-1), 'alice')
    revoked = true
    assert.equal(await nativeAuth(forwarded), null, 'verified identity expires when native dispatch returns')
    revoked = false
  }
})

test('Plan and ordinary messages reach the same Bot session with distinct Eve delivery authority', async () => {
  for (const message of ['/plan Compare options', 'Continue as usual']) {
    assert.equal((await sendRoute.handler(request(sessionId, {}, message), args)).status, 202)
  }
  const [planning, ordinary] = sentAuth
  assert.equal(planning?.issuer, evePlanIssuer('fixture-event'))
  assert.equal(ordinary?.issuer, undefined)
  assert.deepEqual(scopeFromAuth(planning), scopeFromAuth(ordinary))
})

test('an expected account scopes delivery and stale selections return 409 before a turn', async () => {
  const expectedModelId = '00000000-0000-4000-8000-000000000008'
  const submit = () => sendRoute.handler(new Request(request(), {
    method: 'POST',
    body: JSON.stringify({ message: 'Continue', clientContext: { expectedModelId } }),
  }), args)
  assert.equal((await submit()).status, 202)
  assert.equal(sentAuth[0]?.issuer, eveModelIssuer(expectedModelId))
  refusal = 'threadModelUnavailable'
  const denied = await submit()
  assert.equal(denied.status, 409)
  assert.deepEqual(await denied.json(), { ok: false, code: refusal, error: refusal })
  assert.equal(sentAuth.length, 1)
})

test('model admission returns only known billing reasons without sending a turn', async () => {
  refusal = 'threadModelUnavailable'
  for (const [reason, code] of [['usage_budget_exhausted', 'usage_budget_exhausted'], ['private', refusal]]) {
    refusalReason = reason
    const response = await sendRoute.handler(request(sessionId, {}, 'Continue'), args)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { ok: false, code, error: code })
  }
  assert.deepEqual(sentAuth, [])
})

test('native admission exposes typed planning validation errors without sending a turn', async () => {
  for (const code of ['messageRequired', 'validationGeneric', 'referenceBroken'] as const) {
    refusal = code
    const response = await sendRoute.handler(request(sessionId, {}, '/plan'), args)
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { ok: false, code, error: code })
  }
  assert.deepEqual(sentAuth, [])
})

test('a recorded Plan receipt returns the original Eve delivery without redispatching it', async () => {
  savedPlanReceipt = { sessionId, deliveryId: 'previous-delivery' }
  const response = await sendRoute.handler(request(sessionId, {}, '/plan Compare options'), args)
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { ok: true, ...savedPlanReceipt })
  assert.deepEqual(sentAuth, [])
})

test('a retired Plan repeatedly returns a conflict without dispatching a turn', async () => {
  refusal = 'threadReplaced'
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await sendRoute.handler(request(sessionId, { 'x-mikka-submission-id': operationId }, '/plan Compare options'), args)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { ok: false, code: 'threadReplaced', error: 'threadReplaced' })
  }
  assert.deepEqual(sentAuth, [])
})

test('native stream rewrites authenticate once and keep session ownership checks', async () => {
  const streamRoute = route('GET', '/eve/v1/session/:sessionId/stream')
  const original = new Request('https://app.test/eve/v1/session/' + sessionId + '/stream?startIndex=4', { headers: { cookie: 'owner=alice' } })
  const response = await streamRoute.handler(original, args)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /stream.ended/)
  assert.equal(sessionReads, 1)
  assert.equal((await streamRoute.handler(new Request(original, { headers: { cookie: 'owner=bob' } }), args)).status, 404)
})

test('separate requests and failed native dispatch recheck authentication', async () => {
  assert.equal((await sendRoute.handler(request(), args)).status, 202)
  sendFails = true
  assert.equal((await sendRoute.handler(request(), args)).status, 500)
  assert.equal(sessionReads, 2)
  revoked = true
  assert.equal(await nativeAuth(forwarded), null, 'failed dispatch also clears the verified Request')
  assert.equal((await sendRoute.handler(request(), args)).status, 401)
  assert.equal(sessionReads, 4)
})

test('concurrent requests retain their own credentials and forged scope headers cannot lend identity', async () => {
  const gate = Promise.withResolvers<void>()
  pauseAuthentication = gate.promise
  const owner = sendRoute.handler(request(), args)
  const foreign = sendRoute.handler(request(sessionId, { cookie: 'owner=bob', 'x-mikka-eve-scope': JSON.stringify({ ownerId: 'alice', botId, workspaceId }) }), args)
  gate.resolve()
  const responses = await Promise.all([owner, foreign])
  assert.deepEqual(responses.map(response => response.status), [202, 404])
  assert.equal(sessionReads, 2)
  assert.deepEqual(admittedOwners, ['alice'])
  assert.equal((await sendRoute.handler(request(sessionId, { authorization: 'Bearer invalid' }), args)).status, 401)
  assert.equal((await sendRoute.handler(request(sessionId, { origin: 'https://other.test' }), args)).status, 401)
})

test('session lookup failures reach Eve error handling without admitting the message', async () => {
  const outage = new Error('fixture database unavailable')
  scopeReadFailure = outage
  await assert.rejects(async () => sendRoute.handler(request(), args), error => error === outage)
  assert.deepEqual(admittedOwners, [])
})

test('Goal Resume reuses the exact Eve delivery when its initial acknowledgment is lost', async () => {
  const resumeRoute = route('POST', '/eve/v1/mikka/goals/:sessionId')
  const keys: Array<string | undefined> = []
  const failure = new Error('native delivery acknowledgment lost')
  const resumeArgs = { ...args, resolveSession: async () => ({
    id: sessionId,
    async send(_message: unknown, options: { idempotencyKey?: string }) {
      keys.push(options.idempotencyKey)
      if (keys.length === 1) throw failure
      return { sessionId, deliveryId: 'fixture-delivery' }
    },
  }) } as unknown as RouteHandlerArgs
  const resume = () => resumeRoute.handler(new Request('https://app.test/eve/v1/mikka/goals/' + sessionId, {
    method: 'POST', headers: { origin: 'https://app.test', cookie: 'owner=alice', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'resume', goalId, generation: 1, operationId }),
  }), resumeArgs)
  await assert.rejects(async () => resume(), error => error instanceof Error && error.cause === failure)
  assert.equal((await resume()).status, 200)
  assert.deepEqual(keys, [`mikka-goal-resume:${operationId}`, `mikka-goal-resume:${operationId}`])
})

test('the Bot channel exposes no Worker endpoint and rejects private Factory deliveries', async () => {
  assert.equal(route('POST', '/eve/v1/mikka/factory-attempts'), undefined)
  const scope = { ownerId: 'alice', botId, workspaceId, surface: 'factory' as const }
  const headers = { authorization: internalEveAuthorization(scope), 'content-type': 'application/json' }
  const events = route('POST', '/eve/v1/mikka/events')
  const sent = await events.handler(new Request('https://app.test/eve/v1/mikka/events', {
    method: 'POST', headers, body: JSON.stringify({ eventId: operationId }),
  }), args)
  assert.equal(sent.status, 401)
  assert.equal((await sendRoute.handler(request(sessionId, headers), args)).status, 401)
  assert.equal(eventQueries, 0)
  assert.equal(sessionReads, 0)
})

test('internal events route returns 401 on revoked scope before reading events and preserves DB failures', async () => {
  const eventsRoute = route('POST', '/eve/v1/mikka/events')
  const scope = { ownerId: 'alice', botId, workspaceId, surface: 'web' as const }
  const makeRequest = () => new Request('https://app.test/eve/v1/mikka/events', {
    method: 'POST',
    headers: { authorization: internalEveAuthorization(scope), 'content-type': 'application/json' },
    body: JSON.stringify({ eventId: operationId }),
  })

  taskWorkspaceError = new ActionFailureError('workspaceAccessDenied')
  const revokedRes = await eventsRoute.handler(makeRequest(), args)
  assert.equal(revokedRes.status, 401)
  assert.deepEqual(await revokedRes.json(), { ok: false, error: 'authRequired' })
  assert.equal(eventQueries, 0)

  taskWorkspaceError = undefined
  botExists = false
  const missingBotRes = await eventsRoute.handler(makeRequest(), args)
  assert.equal(missingBotRes.status, 401)
  assert.deepEqual(await missingBotRes.json(), { ok: false, error: 'authRequired' })
  assert.equal(eventQueries, 0)

  botExists = true
  const outage = Object.assign(new Error('relation "mikka_workspace_members" does not exist'), { code: '42P01' })
  taskWorkspaceError = outage
  await assert.rejects(() => eventsRoute.handler(makeRequest(), args), error => error === outage)
  assert.equal(eventQueries, 0)
})

test('goal session route returns 404 when membership is revoked during session verification and preserves DB failures', async () => {
  const goalsRoute = route('GET', '/eve/v1/mikka/goals')
  const goalArgs = { ...args, resolveSession: async () => ({ id: sessionId }) } as unknown as RouteHandlerArgs
  const makeRequest = () => new Request('https://app.test/eve/v1/mikka/goals', { headers: { cookie: 'owner=alice' } })

  taskWorkspaceError = new ActionFailureError('workspaceAccessDenied')
  const denied = await goalsRoute.handler(makeRequest(), goalArgs)
  assert.equal(denied.status, 404)
  assert.deepEqual(await denied.json(), { error: 'notFound' })

  const outage = Object.assign(new Error('database offline'), { code: '57P01' })
  taskWorkspaceError = outage
  await assert.rejects(() => goalsRoute.handler(makeRequest(), goalArgs), error => error === outage)
})
