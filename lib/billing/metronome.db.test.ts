import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Metronome from '@metronome/sdk'
import { Pool } from 'pg'
import { liteLlmRequest } from '@mikka/protocol/model-gateway-routes'
import { converter, masterKey, sharedContext } from '../../tests/fakes/litellm-container.mjs'
import { startFakeLiteLlm } from '../../tests/fakes/litellm.mjs'
import { seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { createBillingDualDatabase } from '../../tests/support/billing-dual-db'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { HostedUsageStore } from '../abuse/store'
import { authorizeUsage, type usageEvent } from './metronome'
import { deliverMeteredUsage } from './metronome-delivery'

test('contract rates gate dispatch, then one usage receipt survives an ambiguous ingest', { skip: !disposableDatabase() }, async t => {
  const fixture = await createBillingDualDatabase()
  const pool = new Pool({ connectionString: fixture.appDatabaseUrl })
  t.after(async () => { await pool.end(); await fixture.close() })
  const { workspacePool } = await import('../workspace-db')
  const ownerId = await seedUser(workspacePool, 'role-pricing')
  const { id: payer } = await seedWorkspace(workspacePool, ownerId, [{ userId: ownerId, role: 'admin' }])
  t.after(async () => { await workspacePool.end(); await (await import('../db')).pool.end() })
  const customer = randomUUID(), contract = randomUUID()
  const model = 'fixture/cloud', id = randomUUID(), delayed = randomUUID()
  await pool.query(`INSERT INTO workspace_billing ("workspaceId","metronomeCustomerId","metronomeContractId") VALUES ($1,$2,$3)`,
    [payer, customer, contract])
  await pool.query('INSERT INTO hosted_verifications ("workspaceId") VALUES ($1)', [payer])
  await pool.query(`INSERT INTO workspace_credit_grants (id,"workspaceId",points,bucket,reason,"externalId")
    VALUES ($1,$2,100,'purchased','fixture',$3)`, [randomUUID(), payer, randomUUID()])
  process.env.MIKKA_LITELLM_URL = 'https://meter.example.invalid'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'fixture'
  const price = { input: 1, output: 2, input_cache_read: 1, input_cache_write: 1, input_tiers: [{ min: 0, cost: 1 }] }
  const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_tokens']
  const credit_type = { name: 'USD (cents)' }
  const sent: ReturnType<typeof usageEvent>[][] = []
  let quotes = 0, rejected = false
  const catalog = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://meter.example.invalid/v1/mikka/catalog')
    return Response.json({ data: [{ id: model, owned_by: 'fixture', type: 'language', tags: ['tool-use'],
      pricing: price }] })
  })
  const client = new Metronome({
    bearerToken: 'fixture', maxRetries: 0, logLevel: 'off',
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      switch (new URL(String(url)).pathname) {
        case '/v1/contracts/getContractRateSchedule':
          assert.equal(body.contract_id, contract)
          return Response.json({ data: fields.map(mikka_quantity => ({
            entitled: true, product_custom_fields: { mikka_quantity }, list_rate: { rate_type: 'FLAT', price: 1, credit_type },
          })) })
        case `/v1/customers/${customer}/previewEvents`:
          quotes++
          if (!rejected && body.events[0].properties.output_tokens === 9) return Response.json({ data: [] })
          return Response.json({ data: [{ contract_id: contract, credit_type, total: 0.0003,
            line_items: fields.map(mikka_quantity => ({ type: 'usage', product_custom_fields: { mikka_quantity } })),
          }] })
        case '/v1/ingest':
          sent.push(body)
          return new Response(null, { status: rejected ? 400 : sent.length === 1 ? 503 : 200 })
        default: assert.fail('Unexpected billing endpoint')
      }
    },
  })
  const store = new HostedUsageStore(pool, {
    authorizeUsage: (db, workspace, label, tier) => authorizeUsage(db, workspace, label, tier, client),
  })
  await assert.rejects(store.reserve(randomUUID(), model, randomUUID()), { code: 'points_exhausted' })
  await assert.rejects(store.reserve(payer, model, id), { code: 'usage_cost_unavailable' })
  fields.push('output_tokens')
  price.input_tiers.push({ min: 200001, cost: 2 })
  await assert.rejects(store.reserve(payer, model, id), { code: 'usage_cost_unavailable' })
  price.input_tiers.pop()
  for (const call of [id, delayed]) {
    await store.reserve(payer, model, call)
    assert.equal(await store.settle(call, 999, 10, call === id ? 2 : 9, undefined, { read: 3, write: 2 }), 'queued')
  }
  const balance = async () => (await store.balance(payer)).purchased
  const before = await balance()
  await assert.rejects(deliverMeteredUsage(pool, client), { status: 503 })
  assert.equal(await balance(), before - 3)
  assert.equal(sent[0].length, 1)
  assert.deepEqual(sent[0][0].properties, {
    model, provider: 'fixture', context_tier: 'standard', service_tier: 'standard', region: 'global',
    input_tokens: 5, cached_input_tokens: 3, cache_write_tokens: 2, output_tokens: 2,
  })
  await pool.query('UPDATE hosted_usage SET "metronomeDueAt"=now() WHERE id=$1', [id])
  await deliverMeteredUsage(pool, client)
  assert.equal(quotes, 2)
  assert.deepEqual(sent[1], sent[0])
  assert.equal(await balance(), before - 3)
  const { rows } = await pool.query('SELECT id FROM hosted_usage WHERE "metronomeDueAt" IS NOT NULL')
  assert.deepEqual(rows, [{ id: delayed }])
  rejected = true
  await pool.query('UPDATE hosted_usage SET "metronomeDueAt"=now() WHERE id=$1', [delayed])
  await deliverMeteredUsage(pool, client)
  const rejectedRow = await pool.query(`SELECT "metronomeDueAt", "metronomeRejectedStatus", "metronomeIngestedAt"
    FROM hosted_usage WHERE id=$1`, [delayed])
  assert.deepEqual(rejectedRow.rows, [{ metronomeDueAt: null, metronomeRejectedStatus: 400, metronomeIngestedAt: null }])
  const partial = randomUUID()
  await store.reserve(payer, model, partial)
  assert.equal(await store.settle(partial, 999, 10, 0, 'missing-output', null), 'unknown')
  await deliverMeteredUsage(pool, client)
  assert.equal(sent.length, 3)

  // Native search buys the inclusive provider receipt, even when the model uses a paid mode.
  const search = randomUUID()
  const reserve = (tier: string) => store.reserve(payer, model, search, undefined, undefined, false, tier)
  await assert.rejects(reserve('pro'), { code: 'usage_cost_unavailable' })
  await assert.rejects(reserve('native_search'), { code: 'usage_cost_unavailable' })
  fields.splice(0, fields.length, 'receipt_micro_usd')
  rejected = false
  await reserve('native_search')
  await store.settle(search, 999, 10, 2)
  await deliverMeteredUsage(pool, client)
  assert.equal(sent.length, 4)
  assert.deepEqual(sent[3].map(event => [event.event_type, event.properties]), [['mikka-native-search', {
    model, provider: 'fixture', context_tier: 'standard', service_tier: 'native_search', region: 'global', receipt_micro_usd: 999,
  }]])

  const machine = 'machine/e2b-medium'
  fields.splice(0, fields.length, 'active_seconds')
  assert.deepEqual((await authorizeUsage(pool, payer, machine, undefined, client))?.dimensions, { provider: 'e2b', size: 'medium' })
  const offer = { id: machine, vendor: 'fixture', name: 'Model', pricing: price, contextWindow: null, maxTokens: null, tags: [], reasoning: [] }
  await assert.rejects(authorizeUsage(pool, payer, offer, undefined, client), { code: 'usage_cost_unavailable' })

  await t.test('paid roles pin the serving revision, admit the logical alias and ingest exactly its priced usage', async t => {
    catalog.mock.restore()
    const { hostedModel } = await import('../abuse/model')
    const { hostedBillingScope } = await import('../abuse/context')
    const { invokeDecision } = await import('../coordinator/decide')
    const billing = (usage = store) => ({ usage, admit: usage.canUseMikkaPaid.bind(usage) })
    const provider = await startFakeLiteLlm({ apiKey: masterKey,
      answer: () => ({ content: [{ type: 'text', text: 'Title' }] }),
      decision: () => ({ model: 'fixture-judge', answers: [{ type: 'predicate', name: 'ok', probability: 1 }],
        usage: { input_tokens: 8, output_tokens: 2 } }),
    })
    t.after(() => provider.close())
    t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'cloud', MIKKA_LITELLM_URL: 'https://litellm.internal', MIKKA_LITELLM_MASTER_KEY: masterKey })
    const routes = ['mikka-title', 'mikka-decision'].map(model => ({ provider: 'litellm', endpoint: 'https://litellm.internal/v1',
      model, servingProviders: ['litellm'], dataRegions: ['unknown'] }))
    await workspacePool.query(`INSERT INTO workspace_computer_policies ("workspaceId", permission, model_admission)
      VALUES ($1, 'allow', $2)`, [payer, { schemaVersion: 1, routes }])
    const offers = ['fixture/one', 'fixture/two'].map(id => ({ id, owned_by: 'fixture', type: 'language', tags: ['tool-use'], pricing: { input: 1, output: 2 } }))
    const models = (id: string) => [
      { model_name: 'mikka-title', litellm_params: { model: 'vercel_ai_gateway/' + id, api_key: 'os.environ/AI_GATEWAY_API_KEY' } },
      { model_name: 'mikka-decision', litellm_params: { model: 'openai/fixture/judge-decisions', api_key: 'os.environ/AI_GATEWAY_API_KEY', api_base: 'os.environ/VERCEL_AI_GATEWAY_API_BASE' },
        model_info: { mode: 'decisions', base_model: 'two' } },
    ]
    let reads = 0, rotate: string | undefined, upstreamFailure = false
    const calls: string[] = []
    const http = globalThis.fetch
    const ctx = Object.assign(sharedContext(), { fetch: async (request: Request) => {
      const path = new URL(request.url).pathname
      if (path === '/v1/mikka/catalog') {
        reads++
        return Response.json({ data: offers, roles: { 'mikka-title': 'fixture/two' } })
      }
      calls.push((await request.clone().json()).model)
      if (upstreamFailure) return new Response(null, { status: 412, headers: { 'x-mikka-role-unsent': '1' } })
      return http(new Request(provider.url + path, request))
    } })
    let serving = await converter(ctx, models('fixture/one'))
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (rotate && init?.method === 'POST') serving = await converter(ctx, models(rotate))
      return liteLlmRequest(new Request(input, init), serving)
    })
    const title = await hostedModel(payer, 'mikka-title', undefined, ownerId, billing())
    const generate = () => Promise.resolve(title.doGenerate({ prompt: [] }))
    await assert.rejects(generate(), { code: 'usage_cost_unavailable' }) // Missing token rates.
    fields.splice(0, fields.length, 'input_tokens', 'output_tokens')
    assert.deepEqual(calls, [])
    const result = await generate()
    assert.doesNotMatch(JSON.stringify(result), /mikka-title@/)
    rotate = 'fixture/two'
    await assert.rejects(generate(), { code: 'usage_cost_unavailable' })
    rotate = undefined
    assert.deepEqual(calls, ['mikka-title'])
    const stream = await title.doStream({ prompt: [] })
    await stream.stream.pipeTo(new WritableStream())
    const questions = [{ type: 'predicate' as const, name: 'ok', instructions: 'Test' }]
    const decide = (usage = store) => hostedBillingScope.run({ workspaceId: payer, ownerId },
      () => invokeDecision('fixture', 'test', questions, undefined, undefined, billing(usage)))
    const decision = await decide()
    const logical = JSON.stringify({ model: 'mikka-decision', input: 'test', questions })
    assert.equal(decision?.execution.requestDigest, createHash('sha256').update(logical).digest('hex'))
    assert.deepEqual(calls, ['mikka-title', 'mikka-title', 'mikka-decision'])
    assert.equal(reads, 5)
    await deliverMeteredUsage(pool, client)
    assert.equal(sent.length, 5)
    assert.deepEqual(sent[4].map(({ properties: p }) => 'output_tokens' in p && [p.model, p.provider, p.input_tokens, p.output_tokens]).sort(), [
      ['fixture/one', 'fixture', 11, 7], ['fixture/two', 'fixture', 11, 7], ['fixture/two', 'fixture', 8, 2],
    ])
    upstreamFailure = true
    await assert.rejects(generate())
    upstreamFailure = false
    rotate = 'fixture/one'
    assert.equal(await decide(), null)
    rotate = undefined
    assert.deepEqual(calls, ['mikka-title', 'mikka-title', 'mikka-decision', 'mikka-title'])
    const ledger = await pool.query(`SELECT model,state,"costMicroUsd"::int AS cost FROM hosted_usage
      WHERE "workspaceId"=$1 AND model LIKE 'mikka-%' ORDER BY "createdAt"`, [payer])
    assert.deepEqual(ledger.rows, [
      { model: 'mikka-title', state: 'settled', cost: 3 }, { model: 'mikka-title', state: 'settled', cost: 0 },
      { model: 'mikka-title', state: 'settled', cost: 3 }, { model: 'mikka-decision', state: 'settled', cost: 3 },
      { model: 'mikka-title', state: 'unknown', cost: null },
      { model: 'mikka-decision', state: 'settled', cost: 0 },
    ])
    // Connected billing settles synchronously. Community has no paid contract.
    for (const metered of [true, false]) {
      process.env.MIKKA_EDITION = metered ? 'cloud' : 'community'
      const usage = new HostedUsageStore(pool, { metered })
      const connected = await hostedModel(payer, 'mikka-title', undefined, ownerId, billing(usage))
      await connected.doGenerate({ prompt: [] })
      assert.ok(await decide(usage))
    }
    assert.equal(reads, 7)
    const synchronous = await pool.query(`SELECT model,"costMicroUsd"::int AS cost FROM hosted_usage
      WHERE "workspaceId"=$1 AND "metronomeCustomerId" IS NULL ORDER BY model`, [payer])
    assert.deepEqual(synchronous.rows, [{ model: 'mikka-decision', cost: 1234 }, { model: 'mikka-title', cost: 1234 }])
  })
})
