import assert from 'node:assert/strict'
import test from 'node:test'
import { handleEveProductRequest, type EveProductGatewayServices } from './product-gateway'

const scope = { ownerId: 'owner', botId: 'b11e5145-bf3e-4a30-b7de-745c386813c4', workspaceId: '33a75a6c-5e29-4cd3-99d9-e45f8f836912', surface: 'web' as const }
const body = { operation: 'execute', sessionId: 'wrun_session', turnId: 'turn_1', executionId: '653d6418-3a58-417e-8aeb-0a56b8d46ac2', name: 'read_issue', input: { id: 'issue_1' }, callId: 'call_1' }
const request = (value: unknown) => new Request('https://app.example/mikka/api/internal/eve/tools', { method: 'POST', body: JSON.stringify(value) })

test('unauthenticated requests are refused before body parsing, session lookup or tool work', async () => {
  let touched = false
  const services: EveProductGatewayServices = { authorize: async () => null, assertSession: async () => { touched = true }, run: async () => { touched = true } }
  const response = await handleEveProductRequest(request(body), services)
  assert.equal(response.status, 401)
  assert.equal(touched, false)
})

test('an authenticated request still needs authorization to its persisted session before tool execution', async () => {
  let invoked = false
  const response = await handleEveProductRequest(request(body), {
    authorize: async () => scope,
    assertSession: async (actual, id) => { assert.deepEqual(actual, scope); assert.equal(id, body.sessionId); throw new Error('notFound') },
    run: async () => { invoked = true },
  })
  assert.equal(response.status, 404)
  assert.equal(invoked, false)
})

test('client fields cannot choose another owner, Workspace or schedule authority', async () => {
  for (const extra of [{ ownerId: 'other' }, { workspaceId: scope.workspaceId }, { sourceEventId: 'invented' }, { scheduledRead: { allowedActions: ['dispatch_run'] } }]) {
    const response = await handleEveProductRequest(request({ ...body, ...extra }), {
      authorize: async () => scope,
      assertSession: async () => { throw new Error('should not reach authorization') },
      run: async () => { throw new Error('should not run') },
    })
    assert.equal(response.status, 400)
  }
})

test('tool arguments and cancellation signal reach the authorized product service without another model loop', async () => {
  const req = request(body)
  const response = await handleEveProductRequest(req, {
    authorize: async () => scope, assertSession: async () => {},
    run: async (actual, input, signal) => {
      assert.deepEqual(actual, scope); assert.deepEqual(input, body); assert.equal(signal, req.signal)
      return { output: { title: 'The current issue' } }
    },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { output: { title: 'The current issue' } })
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
})

test('a Web Search model snapshot is bound to the internal Eve Bot and requested operation', async () => {
  const snapshot = { type: 'api_key', keyId: 'a902d597-81d1-40c2-9dee-bad80365874b', ownerId: scope.ownerId, consumerId: scope.botId,
    workspaceId: scope.workspaceId, modelId: 'fixture/original-model' }
  const search = { ...body, name: 'web_search', input: { query: 'fixture' }, webSearchModel: snapshot }
  const calls: unknown[] = []
  const services: EveProductGatewayServices = { authorize: async () => scope, assertSession: async () => {}, run: async (_scope, input) => {
    calls.push(input)
    return { output: {} }
  } }
  assert.equal((await handleEveProductRequest(request(search), services)).status, 200)
  assert.deepEqual(calls, [search])
  assert.equal((await handleEveProductRequest(request({ ...search, webSearchModel: null }), services)).status, 200)
  assert.deepEqual(calls, [search, { ...search, webSearchModel: null }])
  for (const denied of [
    { ...search, webSearchModel: { ...snapshot, workspaceId: snapshot.keyId } },
    { ...search, webSearchModel: { ...snapshot, coordinator: true } },
    { ...search, name: 'read_issue' },
  ]) assert.equal((await handleEveProductRequest(request(denied), services)).status, 404)
  assert.equal((await handleEveProductRequest(request(search), { ...services,
    authorize: async () => ({ ...scope, surface: 'factory' }),
  })).status, 404)
  assert.equal(calls.length, 2)
})

test('review and execution use separate strict host operations; an older responder field is accepted and ignored', async () => {
  const responder = { authenticator: 'mikka', principalType: 'user', principalId: scope.ownerId,
    attributes: { botId: scope.botId, workspaceId: scope.workspaceId, surface: scope.surface } }
  const seen: unknown[] = []
  const services: EveProductGatewayServices = { authorize: async () => scope, assertSession: async () => {}, run: async (_scope, input, _signal, request) => {
    assert.equal(request.headers.get('authorization'), 'Bearer trusted-service-fixture')
    seen.push(input)
    return input.operation === 'approval' ? { status: 'not-applicable' } : { output: 'sent' }
  } }
  for (const value of [{ ...body, operation: 'approval' }, { ...body, approvalResponder: responder }]) {
    const req = request(value)
    req.headers.set('authorization', 'Bearer trusted-service-fixture')
    assert.equal((await handleEveProductRequest(req, services)).status, 200)
  }
  assert.equal(seen.length, 2)
  for (const value of [
    { ...body, operation: 'approval', approvalResponder: responder },
    { ...body, approvalResponder: { ...responder, getToken: 'model-chosen' } },
    { ...body, approvalResponder: { ...responder, attributes: { ...responder.attributes, sourceEventId: 'forged' } } },
  ]) assert.equal((await handleEveProductRequest(request(value), services)).status, 400)
  assert.equal(seen.length, 2)
})

test('native settlement is scoped and cannot supply its own event or schedule authority', async () => {
  const seen: unknown[] = []
  const services: EveProductGatewayServices = { authorize: async () => scope, assertSession: async () => {}, run: async (_scope, input) => { seen.push(input); return { ok: true } } }
  const finish = { operation: 'finish', sessionId: body.sessionId, turnId: body.turnId, outcome: 'completed', messages: [] }
  assert.equal((await handleEveProductRequest(request(finish), services)).status, 200)
  const factory: EveProductGatewayServices = {
    ...services, authorize: async () => ({ ...scope, surface: 'factory' }),
  }
  for (const operation of [finish, body, { ...body, operation: 'approval' }]) {
    assert.equal((await handleEveProductRequest(request(operation), factory)).status, 404)
  }
  assert.equal((await handleEveProductRequest(request({ ...finish, sourceEventId: 'forged' }), services)).status, 400)
  assert.equal((await handleEveProductRequest(request({ ...finish, scheduledRead: { leaseToken: 'forged' } }), services)).status, 400)
  assert.equal((await handleEveProductRequest(request({ ...finish, outcome: 'invented' }), services)).status, 400)
  assert.equal(seen.length, 1)
})

test('catalogue discovery only sends bounded frozen inputs for an authenticated chat turn', async () => {
  const catalogue = {
    operation: 'catalogue', version: 1, sessionId: body.sessionId, turnId: body.turnId,
    policy: { effectiveTools: ['list_issues'], mailboxTools: [] },
    runtime: { harness: 'ai_sdk', model: 'fixture-model', managed: true },
  }
  const seen: unknown[] = []
  const services: EveProductGatewayServices = {
    authorize: async () => scope,
    assertSession: async (actual, sessionId) => {
      assert.deepEqual(actual, scope)
      assert.equal(sessionId, catalogue.sessionId)
    },
    run: async (_scope, input) => {
      seen.push(input)
      return { version: 1, entries: [] }
    },
  }
  const accepted = await handleEveProductRequest(request(catalogue), services)
  assert.deepEqual(await accepted.json(), { version: 1, entries: [] })
  assert.equal(accepted.headers.get('cache-control'), 'private, no-store')
  for (const extra of [{ version: 2 }, { sourceEventId: 'forged' }, { scheduledRead: null }, { executionId: body.executionId }]) {
    assert.equal((await handleEveProductRequest(request({ ...catalogue, ...extra }), services)).status, 400)
  }
  assert.equal((await handleEveProductRequest(request(catalogue), {
    ...services, authorize: async () => ({ ...scope, surface: 'factory' }),
  })).status, 404)
  assert.deepEqual(seen, [catalogue])
})

test('the versioned attachment operation checks a registered chat before accepting only file IDs', async () => {
  const operation = { operation: 'validateChatAttachments', version: 1, sessionId: body.sessionId,
    fileIds: ['a902d597-81d1-40c2-9dee-bad80365874b'] }
  let calls = 0
  const services: EveProductGatewayServices = {
    authorize: async () => scope,
    assertSession: async (actual, id) => { assert.deepEqual(actual, scope); assert.equal(id, operation.sessionId) },
    run: async (actual, input) => {
      assert.deepEqual(actual, scope)
      assert.deepEqual(input, operation)
      calls++
      return { status: 'validated' }
    },
  }
  const response = await handleEveProductRequest(request(operation), services)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'validated' })
  for (const invalid of [
    { ...operation, version: 2 }, { ...operation, workspaceId: scope.workspaceId },
    { ...operation, fileIds: [] }, { ...operation, fileIds: ['not-a-file-id'] },
    { ...operation, fileIds: [...operation.fileIds, operation.fileIds[0].toUpperCase()] },
  ]) assert.equal((await handleEveProductRequest(request(invalid), services)).status, 400)
  const factory = await handleEveProductRequest(request(operation), { ...services,
    authorize: async () => ({ ...scope, surface: 'factory' }),
  })
  assert.equal(factory.status, 404)
  const unbound = await handleEveProductRequest(request(operation), { ...services,
    assertSession: async () => { throw new Error('notFound') },
  })
  assert.equal(unbound.status, 404)
  assert.equal(calls, 1)
})

test('malformed and oversized arguments fail before execution; raw provider failures never leave', async () => {
  const services: EveProductGatewayServices = { authorize: async () => scope, assertSession: async () => {}, run: async () => { throw new Error('provider body: private fixture token') } }
  const failed = await handleEveProductRequest(request(body), services)
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { error: 'failed' })
  assert.equal((await handleEveProductRequest(request({ ...body, input: 'x'.repeat(512 * 1024) }), services)).status, 400)
  assert.equal((await handleEveProductRequest(new Request('https://app.example', { method: 'POST', body: '{bad' }), services)).status, 400)
})
