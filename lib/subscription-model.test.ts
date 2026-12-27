import assert from 'node:assert/strict'
import { test } from 'node:test'
import { streamText } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { subscriptionFixture } from '@mikka/protocol/test-fixtures/subscription'
import { agentModelSourceSchema, resolveAgentModel } from './agent-model'
import { SubscriptionService } from './subscription-service'

const source = { type: 'subscription' as const, bindingId: '10000000-0000-4000-8000-000000000001' }
test('browser model selection accepts a binding reference, rejects credential and endpoint input', () => {
  assert.equal(agentModelSourceSchema.safeParse(source).success, true)
  assert.equal(agentModelSourceSchema.safeParse({ ...source, accessToken: 'synthetic-placeholder' }).success, false)
  assert.equal(agentModelSourceSchema.safeParse({ ...source, endpoint: 'https://untrusted.invalid' }).success, false)
})

function fixture(route: 'codex_cpa' | 'claude_cpa' | 'openai_siwc') {
  const { use, access } = subscriptionFixture(route)
  const { quota, ...connection } = access.connection!
  quota.observedAt = new Date().toISOString()
  const row = { ...connection, quota, provider: route === 'claude_cpa' ? 'claude' : 'codex', epoch: '1' }
  const modelId = 'fixture-model'
  let streams = 0, reads = 0
  const repository = {
    binding: async () => ({ ...access.binding, modelId }),
    connection: async () => { reads++; return row },
    scope: () => ({}), saveQuota: async () => {},
  } as unknown as SubscriptionService['repository']
  const worker = { forUse() { return this }, call: async () => ({ status: 200 }) }
  const service = new SubscriptionService(repository, () => worker as never, { ready: () => true, nativeIsolation: 'none' },
    () => quota, async () => {}, async () => {}, undefined, undefined, async (scope, model) => {
      assert.deepEqual(scope, use)
      assert.equal(model, modelId)
      streams++
      const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta: { content: 'subscription fixture' }, finish_reason: 'stop' }] }
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
  const resolve = () => resolveAgentModel(source, {
    defaultModel: () => { throw new Error('paid fallback invoked') },
    subscriptionModel: bindingId => service.model({ ...use, bindingId }),
  })
  return { row, resolve, get streams() { return streams }, get reads() { return reads } }
}

for (const route of ['codex_cpa', 'claude_cpa', 'openai_siwc'] as const) {
  test(`two ${route} turns use the selected binding without login or paid fallback`, async () => {
    const backend = fixture(route)
    const model = await backend.resolve()
    assert.equal(backend.reads, 2, 'one access check with its revision fence at construction')
    for (let task = 0; task < 2; task++) {
      assert.equal(await streamText({ model, prompt: 'Synthetic turn', maxRetries: 0 }).text, 'subscription fixture')
    }
    assert.equal(backend.streams, 2)
    if (typeof model === 'string') throw new Error('expected bound model')
    backend.row.state = 'disconnected'
    await assert.rejects(async () => model.doStream({ prompt: [] }), { code: 'disconnected' })
    await assert.rejects(async () => model.doGenerate({ prompt: [] }), { code: 'disconnected' })
    assert.equal(backend.streams, 2, 'every SDK step must reauthorize before using the transport')
  })
}

test('quota and cross-user refusals never reach inference or select a paid provider', async () => {
  for (const reason of ['quota_exhausted', 'quota_unknown', 'account_unavailable'] as const) {
    const backend = fixture('openai_siwc')
    if (reason === 'quota_exhausted') backend.row.quota.windows[0].used = 1
    if (reason === 'quota_unknown') backend.row.quota.status = 'unknown'
    if (reason === 'account_unavailable') backend.row.ownerId = 'bob'
    await assert.rejects(backend.resolve(), { code: reason })
    assert.equal(backend.streams, 0)
  }
})

test('only an absent subscription selects the default provider', async () => {
  const model = new MockLanguageModelV4()
  const factories = { defaultModel: () => model }
  await assert.rejects(resolveAgentModel(source, factories), { code: 'backend_unavailable' })
  assert.equal(await resolveAgentModel(undefined, factories), model)
})
