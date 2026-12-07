import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import type { HttpRouteDefinition, RouteHandlerArgs } from 'eve/channels'
import { ActionFailureError } from '../action-error'
import { WorkspaceError } from '../workspace-error'

const botId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'
const evaluationId = '33333333-3333-4333-8333-333333333333'
const scope = { ownerId: 'alice', botId, workspaceId, surface: 'web' as const }

let assertScopeError: Error | undefined
let loadWorkspaceError: Error | undefined
let bindingLoads = 0

mock.module(new URL('./scope.ts', import.meta.url).href, {
  namedExports: {
    ...(await import('./scope')),
    async assertEveScope(value: typeof scope) {
      if (assertScopeError) throw assertScopeError
      return value
    },
  },
})
mock.module(new URL('../workspace-access.ts', import.meta.url).href, {
  namedExports: {
    WorkspaceError,
    async loadWorkspaceContext() {
      if (loadWorkspaceError) throw loadWorkspaceError
      return { workspace: { id: workspaceId } }
    },
  },
})
mock.module(new URL('../api-auth.ts', import.meta.url).href, {
  namedExports: {
    apiWorkspaceAllowed: () => true,
  },
})
mock.module(new URL('../coordinator/coordinator-bot.ts', import.meta.url).href, {
  namedExports: {
    chatBotId: async () => botId,
  },
})
mock.module(new URL('../db/index.ts', import.meta.url).href, {
  namedExports: {
    pool: {},
  },
})
mock.module(new URL('./evaluation-store.ts', import.meta.url).href, {
  namedExports: {
    async loadEvaluationBinding() {
      bindingLoads++
      return { id: evaluationId, session_id: null }
    },
    bindEvaluationSession: async () => {},
  },
})

const { internalEveAuthorization } = await import('./auth')
const { resolveEveRequestBot } = await import('./auth-bot')
const { mikkaEvaluationChannel } = await import('./evaluation-channel')

const evaluationCreate = mikkaEvaluationChannel().routes.find(
  route => route.transport !== 'websocket' && route.method === 'POST' && route.path === '/mikka/evaluations/eve/v1/session',
) as HttpRouteDefinition

const session = {
  user: { id: 'alice', name: 'Alice', email: 'alice@example.invalid', image: null },
  session: { id: 'human-alice' },
} as unknown as Parameters<typeof resolveEveRequestBot>[1]

beforeEach(() => {
  mock.property(process, 'env', {
    ...process.env,
    MIKKA_API_INGRESS: '',
    MIKKA_EVE_HOST: '',
    BETTER_AUTH_SECRET: 'synthetic-eve-sibling-scope-fixture-key',
  })
  assertScopeError = undefined
  loadWorkspaceError = undefined
  bindingLoads = 0
})

test('resolveEveRequestBot maps revoked ActionFailureError and botNotFound to null while preserving DB failures', async () => {
  const req = () => new Request('https://app.test/eve/v1/session')

  assert.deepEqual(await resolveEveRequestBot(req(), session), { botId, workspaceId })

  assertScopeError = new ActionFailureError('workspaceAccessDenied')
  assert.equal(await resolveEveRequestBot(req(), session), null)

  assertScopeError = new Error('botNotFound')
  assert.equal(await resolveEveRequestBot(req(), session), null)

  assertScopeError = undefined
  loadWorkspaceError = new WorkspaceError('workspaceNotFound')
  assert.equal(await resolveEveRequestBot(req(), session), null)

  loadWorkspaceError = undefined
  const outage = Object.assign(new Error('relation "mikka_workspace_members" does not exist'), { code: '42P01' })
  assertScopeError = outage
  await assert.rejects(() => resolveEveRequestBot(req(), session), error => error === outage)
})

test('mikkaEvaluationChannel returns 401 on revoked internal scope without loading bindings and preserves DB failures', async () => {
  const makeRequest = () => new Request('https://app.test/mikka/evaluations/eve/v1/session', {
    method: 'POST',
    headers: {
      authorization: internalEveAuthorization(scope),
      'x-mikka-evaluation-id': evaluationId,
      'content-type': 'application/json',
    },
    body: '{}',
  })
  const args = { params: {} } as unknown as RouteHandlerArgs

  assertScopeError = new ActionFailureError('workspaceAccessDenied')
  const revokedRes = await evaluationCreate.handler(makeRequest(), args)
  assert.equal(revokedRes.status, 401)
  assert.deepEqual(await revokedRes.json(), { ok: false, error: 'authRequired' })
  assert.equal(bindingLoads, 0)

  assertScopeError = new Error('botNotFound')
  const missingBotRes = await evaluationCreate.handler(makeRequest(), args)
  assert.equal(missingBotRes.status, 401)
  assert.deepEqual(await missingBotRes.json(), { ok: false, error: 'authRequired' })
  assert.equal(bindingLoads, 0)

  const outage = Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' })
  assertScopeError = outage
  await assert.rejects(() => evaluationCreate.handler(makeRequest(), args), error => error === outage)
  assert.equal(bindingLoads, 0)
})
