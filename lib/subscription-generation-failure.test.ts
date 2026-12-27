import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APICallError, InvalidResponseDataError } from 'ai'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { WorkerRefusal } from './subscription-worker-client'
import { SubscriptionService } from './subscription-service'
import { subscriptionStream } from './subscription-model'
import { subscriptionFixture } from '@mikka/protocol/test-fixtures/subscription'
import { fixtureSubscriptionChat } from '../tests/fixtures/subscription-chat'

test('subscription warnings log only known refusal codes or SDK classes', async t => {
  const logs: string[] = []
  t.mock.method(console, 'warn', (line: string) => logs.push(line))
  for (const [error, code] of [
    [new WorkerRefusal('provider_operation_failed'), 'provider_operation_failed'],
    [new SubscriptionRefusal('quota_unknown'), 'quota_unknown'],
    [new TypeError('fixture-private-text'), 'TypeError'],
    [{ code: 'Not A Code With spaces' }, 'unknown'],
    ['fixture-private-string', 'unknown'],
    [{ code: 'fixture_private_token' }, 'unknown'],
    [new WorkerRefusal('fixture_private_token'), 'WorkerRefusal'],
    [new InvalidResponseDataError({ data: 'fixture-private-data' }), 'AI_InvalidResponseDataError'],
    [new APICallError({ message: 'fixture-private-message', url: 'https://fixture.invalid/private', requestBodyValues: {} }), 'AI_APICallError'],
  ] as const) {
    let reads = 0
    const repository = { connection: async () => {
      if (reads++) throw error
      return { id: 'fixture', state: 'connected' }
    }, scope: () => ({}) } as unknown as SubscriptionService['repository']
    const service = new SubscriptionService(repository, () => { throw new Error('paused') }, { ready: () => true, nativeIsolation: 'none' })
    await service.usage('owner', 'fixture')
    const warning = logs.pop()!
    assert.equal(JSON.parse(warning).code, code)
    assert.doesNotMatch(warning, /fixture[-_]private|Not A Code/)
  }
})

test('subscription stream startup exposes only fixed, typed refusals', async () => {
  const check = async (error: unknown, message: string) => {
    await assert.rejects(subscriptionStream(async () => { throw error }, { credential: 'subscription' }, async (stage, source) => {
      assert.equal(stage, 'start')
      assert.equal(source, error)
    }), { message })
  }
  for (const code of ['subscription_rate_limited', 'provider_access_denied', 'provider_request_rejected', 'provider_temporarily_unavailable', 'provider_route_unavailable']) {
    await check(new Error('SDK fixture-private-text', { cause: new WorkerRefusal(code) }), code)
  }
  await check(new SubscriptionRefusal('stale_binding'), 'stale_binding')
  await check(new WorkerRefusal('invalid_credential_bundle'), 'reconnect_required')
  for (const error of [new Error('fixture-private-text'), { code: 'subscription_rate_limited' }, new WorkerRefusal('fixture_private_token'), new Error('fixture-private-text', { cause: { code: 'reconnect_required' } })]) {
    await check(error, 'subscription_generation_failed')
  }
})

test('the real AI SDK stream retains the fixed worker refusal without exposing upstream text', async t => {
  const logs: string[] = []
  t.mock.method(console, 'warn', (line: string) => logs.push(line))
  const { use, access } = subscriptionFixture('claude_cpa')
  access.connection!.quota.observedAt = new Date().toISOString()
  const binding = { ...access.binding!, modelId: 'fixture-model' }
  const connection = { id: access.connection!.id, ownerId: use.ownerId, workspaceId: use.workspaceId, provider: 'claude', state: 'connected', epoch: '1', quota: access.connection!.quota }
  const repository = { binding: async () => binding, connection: async () => connection, scope: () => ({}) } as unknown as SubscriptionService['repository']
  const sdkError = new APICallError({ message: 'fixture-private-provider-text', url: 'https://fixture.invalid/private', requestBodyValues: { secret: 'fixture-private-input' }, responseBody: 'fixture-private-body', responseHeaders: { authorization: 'fixture-private-header' }, statusCode: 503, cause: Object.assign(new Error('fixture-private-cause'), { code: 'ECONNRESET' }) })
  const frame = (code: string) => {
    const error = { type: 'mikka_subscription_failure', code, message: 'fixture-private-message' }
    return new TextEncoder().encode('data: ' + JSON.stringify({ error }) + '\n\n')
  }
  for (const [source, expected] of [
    [new WorkerRefusal('subscription_rate_limited'), 'subscription_rate_limited'],
    [new Error('fixture-private-provider-text'), 'subscription_generation_failed'],
    [sdkError, 'subscription_generation_failed'],
    [frame('provider_access_denied'), 'provider_access_denied'],
    [frame('fixture-private-code'), 'subscription_generation_failed'],
  ] as const) {
    const logStart = logs.length
    const worker = { stream: () => new ReadableStream<Uint8Array>({ start(controller) {
      if (source instanceof Uint8Array) { controller.enqueue(source); controller.close() }
      else controller.error(source)
    } }) }
    const service = new SubscriptionService(repository, () => { throw new Error('unexpected probe') }, { ready: () => true, nativeIsolation: 'none' },
      undefined, async () => {}, async () => {}, undefined, undefined, fixtureSubscriptionChat(worker))
    const model = await service.model(use)
    assert.equal(model.specificationVersion, 'v4')
    const response = await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] })
    const errors: unknown[] = []
    for await (const part of response.stream) if (part.type === 'error') errors.push(part.error)
    assert.equal(errors.length, 1)
    assert.equal((errors[0] as Error).message, expected)
    if (source instanceof Uint8Array) assert.ok(logs.slice(logStart).some(line => JSON.parse(line).stage === 'stream_part'))
    if (source === sdkError) {
      const diagnostic = logs.slice(logStart).map(line => JSON.parse(line)).find(line => line.stage === 'stream')
      assert.ok(diagnostic, 'the actual SDK error must retain a stream diagnostic')
      assert.equal(diagnostic.code, 'AI_APICallError')
      // The SDK wraps the failed response body with the bridge's HTTP 200;
      // the injected provider status remains on the original error in cause.
      assert.equal(diagnostic.statusCode, 200)
      assert.deepEqual(diagnostic.causes, [
        { errorClass: 'AI_APICallError', errorCode: null, statusCode: 503 },
        { errorClass: 'Error', errorCode: 'ECONNRESET', statusCode: null },
      ])
    }
  }
  assert.ok(!logs.join('\n').includes('fixture-private'))
})

test('the real SDK enforces the bounded hosted-model budget before inference or admission writes', async t => {
  const logs: string[] = []
  let loggingFails = false
  t.mock.method(console, 'warn', (line: string) => {
    if (loggingFails) throw new Error('fixture-private-log-failure')
    logs.push(line)
  })
  const { use, access } = subscriptionFixture('claude_cpa')
  access.connection!.quota.observedAt = new Date().toISOString()
  const binding = { ...access.binding!, modelId: 'fixture-model' }
  const connection = { id: access.connection!.id, ownerId: use.ownerId, workspaceId: use.workspaceId, provider: 'claude', state: 'connected', epoch: '1', quota: access.connection!.quota }
  let workerStarts = 0, admissions = 0, writes = 0
  let capturedPayload: unknown
  const repository = {
    binding: async () => binding, connection: async () => connection, scope: () => ({}),
    saveQuota: async () => { writes++; throw new Error('unexpected fixture write') },
  } as unknown as SubscriptionService['repository']
  const worker = {
    forUse() { return this },
    stream: (_revision: number, _model: string, payload: unknown) => {
      workerStarts++; capturedPayload = payload
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture-model', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }
      const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
      return new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(finish)}\n\ndata: [DONE]\n\n`)); controller.close() } })
    },
  } as unknown as ReturnType<SubscriptionService['worker']>
  const service = new SubscriptionService(repository, () => worker, { ready: () => true, nativeIsolation: 'none' }, undefined, async () => {}, async () => { admissions++ }, undefined, undefined, fixtureSubscriptionChat(worker))
  const model = await service.model(use)
  if (model.specificationVersion !== 'v4') throw new Error('expected current SDK model')
  const invoke = async (text: string) => {
    const response = await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text }] }] })
    for await (const part of response.stream) if (part.type === 'error') throw part.error
  }
  // Measure the real SDK envelope once; no fixture copies its serialization.
  await invoke('')
  const baseline = JSON.stringify(capturedPayload)
  assert.equal(typeof baseline, 'string')
  const limit = 1_048_576
  const envelopeBytes = Buffer.byteLength(baseline, 'utf8')
  const capacity = limit - envelopeBytes
  const multibyteBoundary = '汉'.repeat(Math.floor(capacity / 3)) + 'x'.repeat(capacity % 3)
  const observedCapacity = 266742 - envelopeBytes
  const observedRequest = '汉'.repeat(Math.floor(observedCapacity / 3)) + 'x'.repeat(observedCapacity % 3)
  for (const scenario of [
    { name: 'observed production-size UTF-8 request', text: observedRequest, bytes: 266742, error: null },
    { name: 'ASCII exact byte boundary', text: 'x'.repeat(capacity), bytes: limit, error: null },
    { name: 'UTF-8 exact byte boundary', text: multibyteBoundary, bytes: limit, error: null },
    { name: 'ASCII one byte over keeps its previous refusal', text: 'x'.repeat(capacity + 1), bytes: limit + 1, error: 'backend_unavailable' },
    { name: 'UTF-16 fits the new budget but UTF-8 exceeds', text: multibyteBoundary + 'x', bytes: limit + 1, error: 'backend_unavailable' },
    { name: 'logging cannot replace the refusal', text: multibyteBoundary + 'x', bytes: limit + 1, error: 'backend_unavailable', loggingFails: true },
  ]) {
    await t.test(scenario.name, async () => {
      workerStarts = 0; admissions = 0; logs.length = 0; loggingFails = scenario.loggingFails ?? false
      if (scenario.error) {
        await assert.rejects(invoke(scenario.text), { message: scenario.error })
        assert.equal(workerStarts, 0, 'oversized input must not start the worker stream')
        assert.equal(admissions, 0, 'oversized input must not record another generation admission')
        if (!loggingFails) {
          const boundary = logs.map(line => JSON.parse(line)).find(line => line.msg === 'subscription_request_failure')
          assert.ok(boundary)
          assert.equal(boundary.phase, 'host_input')
          assert.equal(boundary.reason, 'payload_too_large')
          assert.equal(boundary.bytes, scenario.bytes)
          assert.equal(boundary.limit, limit)
          assert.ok(!logs.join('\n').includes('汉'))
        }
      } else {
        await invoke(scenario.text)
        assert.equal(workerStarts, 1)
        assert.equal(admissions, 1)
        assert.equal(Buffer.byteLength(JSON.stringify(capturedPayload), 'utf8'), scenario.bytes)
      }
      assert.equal(writes, 0, 'no credential or quota mutation is needed')
    })
  }
})
