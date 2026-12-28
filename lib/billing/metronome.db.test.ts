import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Metronome from '@metronome/sdk'
import { Pool } from 'pg'
import { createBillingDualDatabase } from '../../tests/support/billing-dual-db'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { HostedUsageStore } from '../abuse/store'
import { authorizeUsage, type usageEvent } from './metronome'
import { deliverMeteredUsage } from './metronome-delivery'

test('contract rates gate dispatch, then one usage receipt survives an ambiguous ingest', { skip: !disposableDatabase() }, async t => {
  const fixture = await createBillingDualDatabase()
  const pool = new Pool({ connectionString: fixture.appDatabaseUrl })
  t.after(async () => { await pool.end(); await fixture.close() })
  const payer = fixture.workspaceId, customer = randomUUID(), contract = randomUUID()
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
  t.mock.method(globalThis, 'fetch', async (url: string) => {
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
})
