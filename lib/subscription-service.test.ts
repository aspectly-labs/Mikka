import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SubscriptionService } from './subscription-service'
import { freezeWorkerDefinition } from './agent-kit/worker'
import { fixtureSubscriptionAccount } from '../tests/fixtures/subscription-chat'

for (const route of ['claude_cpa', 'codex_cpa'] as const) {
  test(`${route}: model construction leaves CPA custody isolated without weakening later access`, async () => {
    const { use, row, repository } = fixtureSubscriptionAccount(route)
    row.workspaceId = 'custody-workspace'
    let memberships = 0, admissions = 0, streams = 0
    const scopes: Array<Parameters<SubscriptionService['worker']>[0]> = []
    const worker = { forUse() { return this }, stream() { streams++; throw new Error('revoked model reached provider') } }
    const service = new SubscriptionService(repository, scope => { scopes.push(scope); return worker as never },
      { ready: () => true, nativeIsolation: 'none' }, undefined, async () => { memberships++ }, async () => { admissions++ })
    const model = await service.model(use)
    assert.deepEqual({ memberships, admissions }, { memberships: 1, admissions: 1 })
    row.quota.status = 'unknown'
    await assert.rejects(service.openLiteLLMChat(use, 'another-model', {}), { code: 'binding_mismatch' })
    assert.deepEqual(scopes, [])

    row.state = 'disconnected'
    await assert.rejects(async () => model.doStream({ prompt: [] }), { code: 'disconnected' })
    assert.deepEqual({ memberships, admissions, streams }, { memberships: 2, admissions: 1, streams: 0 })
  })
}

test('the trusted actual native model checks its own allowance instead of the saved binding model', async () => {
  const { use, row, binding, repository } = fixtureSubscriptionAccount('claude_code_cli')
  binding.modelId = 'claude-opus-5-5'
  row.quota.windows.push({ kind: 'weekly', model: 'Opus', used: 1, resetsAt: null })
  const service = new SubscriptionService(repository, () => { throw new Error('fresh model-scoped quota needs no worker') }, { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined, async () => undefined)
  await service.check(use, undefined, 'claude-haiku-5-5')
  await service.check(use, undefined, 'claude-sonnet-5-5')
  await assert.rejects(service.check(use, undefined, 'claude-opus-5-5'), { code: 'quota_exhausted' })
})

for (const sample of [
  { name: 'hosted model', route: 'claude_cpa', preparation: 'prepareStream' },
  { name: 'native execution', route: 'claude_code_cli', preparation: 'prepare' },
  { name: 'run-bound model', route: 'claude_cpa', preparation: 'prepare', runId: 'fixture-run' },
] as const) test(`${sample.name}: a crossed quota reset refreshes allowance with its supported preparation`, async () => {
  const { use, row, binding, repository } = fixtureSubscriptionAccount(sample.route)
  if ('runId' in sample) use.runId = sample.runId
  binding.modelId = 'claude-haiku-5-5'
  const now = Date.now()
  row.quota.observedAt = new Date(now - 2_000).toISOString()
  row.quota.windows = [{ kind: 'five_hour', used: 1, resetsAt: new Date(now - 1_000).toISOString() }]
  const methods: string[] = []
  repository.saveQuota = async (_row, quota) => { row.quota = quota }
  const worker = (() => ({ forUse: (actual: typeof use) => {
    assert.deepEqual(actual, use)
    return { call: async (method: string) => { methods.push(method); return { status: 200, body: { five_hour: { utilization: 20 } } } } }
  } })) as never
  const service = new SubscriptionService(repository, worker, { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined, async () => undefined)
  await service.check(use)
  assert.deepEqual(methods, [sample.preparation, 'quota'])
  assert.equal(row.quota.windows[0].used, .2)
  await service.check(use)
  assert.deepEqual(methods, [sample.preparation, 'quota'], 'fresh allowance does not repeat custody or provider reads')

  row.quota.status = 'unknown'
  repository.saveQuota = async () => { row.epoch = '2' }
  await assert.rejects(service.check(use), { code: 'stale_binding' }, 'a reconnect during quota refresh wins')
})

for (const route of ['codex_cpa', 'claude_cpa', 'codex_cli', 'claude_code_cli'] as const) {
  test(`${route}: the owner's subscription works in another authorized workspace without moving its custody scope`, async () => {
    const { use, row: connection, repository } = fixtureSubscriptionAccount(route)
    connection.workspaceId = 'original-workspace'
    const membership: unknown[][] = []
    let revoked = false
    const service = new SubscriptionService(repository, () => { throw new Error('fresh quota needs no worker') },
      { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined,
      async (...scope) => { if (revoked) throw new Error('membership revoked'); membership.push(scope) })

    const result = await service.check(use)
    assert.equal(result.binding.workspaceId, use.workspaceId)
    assert.equal(result.connection.workspaceId, 'original-workspace')
    assert.equal(result.backend.workspaceId, 'original-workspace')
    assert.equal(connection.workspaceId, 'original-workspace', 'never rewrite the vault-bound connection scope')
    assert.deepEqual(membership, [[use.ownerId, use.workspaceId, use.consumerId]])

    await assert.rejects(service.check({ ...use, workspaceId: 'unbound-workspace' }), { code: 'binding_mismatch' })
    revoked = true
    await assert.rejects(service.check(use), /membership revoked/)
  })
}

for (const route of ['codex_cli', 'claude_code_cli'] as const) {
  test(`${route}: context checks both admissions without generation audit; actual requests retain audit`, async () => {
    const { use, repository } = fixtureSubscriptionAccount(route)
    const admissions: Array<boolean | undefined> = [], methods: string[] = []
    let denyAt = 0
    const refusal = new Error('modelPolicyRevoked')
    const worker = { forUse() { return this }, async call(method: string) {
      methods.push(method)
      return { accountId: 'fixture-account', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    }, async nativeRequest() { methods.push('request'); return { contentType: 'text/event-stream', body: new ReadableStream() } } }
    const service = new SubscriptionService(repository, () => worker as never,
      { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined, async () => undefined,
      async (_scope, _model, _route, _signal, auditAllowed?: boolean) => {
        admissions.push(auditAllowed)
        if (admissions.length === denyAt) throw refusal
      })
    await service.nativeContext(use)
    await service.nativeContext(use)
    assert.deepEqual(admissions, [false, false, false, false])
    assert.deepEqual(methods, ['prepare', 'nativeContext', 'prepare', 'nativeContext'])
    admissions.length = 0; methods.length = 0
    await service.nativeRequest(use, { path: route === 'codex_cli' ? '/responses' : '/v1/messages', headers: {}, body: { model: 'fixture-model' } })
    assert.deepEqual(admissions, [undefined, undefined], 'real generation keeps default audit semantics')
    assert.deepEqual(methods, ['request'])
    for (denyAt of [1, 2]) {
      admissions.length = 0; methods.length = 0
      await assert.rejects(service.nativeContext(use), error => error === refusal)
      assert.equal(admissions.length, denyAt, 'neither pre-access nor post-access admission can be skipped')
      assert.ok(admissions.every(value => value === false))
      assert.deepEqual(methods, [], 'a denied context cannot prepare or invoke the provider worker')
    }
  })
}

test('a full Claude model ID is admitted only by the authorized connection catalogue at its current epoch', async () => {
  const { use, row, binding, repository } = fixtureSubscriptionAccount('claude_code_cli')
  binding.modelId = 'claude-sonnet-5'
  row.modelCatalog = { revision: 1, models: ['claude-sonnet-5'] }
  const calls: string[] = []
  const worker = { forUse() { return this }, async call(method: string) {
    calls.push(method)
    return { accountId: 'fixture-account', expiresAt: new Date(Date.now() + 60_000).toISOString() }
  } }
  const service = new SubscriptionService(repository, () => worker as never,
    { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined, async () => undefined, async () => undefined)
  const context = await service.nativeContext(use, undefined, true)
  assert.equal(context.modelId, 'claude-sonnet-5')
  assert.deepEqual(Object.keys(context).sort(), ['accountId', 'expiresAt', 'modelId', 'revision', 'route'], 'existing daemons keep the same strict response shape')
  for (const catalogue of [null, { revision: 0, models: ['claude-sonnet-5'] }, { revision: 1, models: ['another-model'] }]) {
    row.modelCatalog = catalogue
    calls.length = 0
    await assert.rejects(service.nativeContext(use, undefined, true), { code: 'binding_mismatch' })
    assert.deepEqual(calls, [], 'unknown or stale evidence cannot prepare a provider session')
  }
  await service.nativeContext(use)
  assert.deepEqual(calls, ['prepare', 'nativeContext'], 'legacy model-probe contexts keep their original behavior')
})

test('Claude metadata returns the frozen model and checks catalogue authority when requested', async () => {
  const { use, row, binding, repository } = fixtureSubscriptionAccount('claude_code_cli')
  use.runId = 'fixture-run'
  const model = 'claude-haiku-5-5', boundModel = 'claude-sonnet-5'
  binding.modelId = boundModel
  row.modelCatalog = { revision: 1, models: [model] }
  // Exercise a saved per-run model distinct from the account's catalogue binding.
  const snapshot = freezeWorkerDefinition({ harness: 'claude_code', instructions: '', prompt: 'task', parent: null, executionId: null, subscription: binding })
  const definition = { ...snapshot, cliModelSelection: 'explicit', model }
  repository.pool.query = (async () => ({ rows: [{ userId: use.ownerId, agentDefinition: definition }] })) as never
  repository.connection = async (ownerId, connectionId) => {
    assert.equal(ownerId, use.ownerId)
    assert.equal(connectionId, binding.connectionId, 'only the selected account can provide evidence')
    return row
  }
  const calls: string[] = []
  const worker = { forUse() { return this }, async call(method: string) {
    calls.push(method)
    return { accountId: 'fixture-account', expiresAt: '2030-01-01T00:00:00.000Z' }
  } }
  const service = new SubscriptionService(repository, () => worker as never,
    { ready: () => true, nativeIsolation: 'verified_runtime' }, undefined, async () => undefined, async () => undefined)
  const context = await service.nativeContext(use)
  assert.equal(context.modelId, model)
  assert.deepEqual(Object.keys(context).sort(), ['accountId', 'expiresAt', 'modelId', 'revision', 'route'])
  row.modelCatalog = { revision: 1, models: [boundModel] }
  assert.equal((await service.nativeContext(use, undefined, true)).modelId, model)
  for (const catalogue of [null, { revision: 0, models: [boundModel] }, { revision: 1, models: [model] }]) {
    row.modelCatalog = catalogue
    await assert.rejects(service.nativeContext(use, undefined, true), { code: 'binding_mismatch' })
  }
  assert.deepEqual(calls, ['prepare', 'nativeContext', 'prepare', 'nativeContext'])
  repository.pool.query = (async () => ({ rows: [{ userId: use.ownerId, agentDefinition: null }] })) as never
  await assert.rejects(service.nativeContext(use), { code: 'binding_mismatch' })
  assert.deepEqual(calls, ['prepare', 'nativeContext', 'prepare', 'nativeContext'])
})
