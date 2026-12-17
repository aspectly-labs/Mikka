import assert from 'node:assert/strict'
import test from 'node:test'
import type { Pool } from 'pg'
import { HostedUsageStore } from '../abuse/store'
import type { StripeConfig } from './stripe'
import { meterEventIdempotencyKey } from './stripe-meters'
import {
  createStripeMeterSettler,
  HOSTED_USAGE_STRIPE_METER_EVENT,
  type SettledUsageReceipt,
  type StripeMeterSettlementFailure,
} from './stripe-meter-settlement'

const TEST_STRIPE_CONFIG: StripeConfig = {
  secretKey: 'sk_test_meter_settlement_0001',
  teamPriceId: null,
  webhookSecret: null,
}

function makeReceipt(overrides?: Partial<SettledUsageReceipt>): SettledUsageReceipt {
  return {
    usageId: 'usage_settled_001',
    workspaceId: '11111111-1111-4111-8111-111111111111',
    model: 'test-model',
    billingSource: 'credits',
    costMicroUsd: 350_000,
    authorizedChargedMicroUsd: 250_000,
    platformMicroUsd: 100_000,
    settledAt: new Date('2026-12-06T12:00:00.000Z'),
    ...overrides,
  }
}

function createMeterFetch(calls: Array<{ url: string; headers: Headers; body: string }>, status = 200): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, headers, body })

    if (status !== 200) {
      return new Response('upstream error', { status })
    }

    const params = new URLSearchParams(body)
    return new Response(
      JSON.stringify({
        object: 'billing.meter_event',
        identifier: params.get('identifier') ?? 'mikka_meter_test',
        event_name: params.get('event_name') ?? HOSTED_USAGE_STRIPE_METER_EVENT,
        timestamp: Number(params.get('timestamp') ?? 0),
        payload: {
          stripe_customer_id: params.get('payload[stripe_customer_id]') ?? '',
          value: params.get('payload[value]') ?? '0',
        },
        livemode: false,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
}

test('createStripeMeterSettler emits authorizedChargedMicroUsd with deterministic idempotency key via lib/billing/stripe-meters.ts', async () => {
  const calls: Array<{ url: string; headers: Headers; body: string }> = []
  const settler = createStripeMeterSettler({
    resolveStripeConfig: () => TEST_STRIPE_CONFIG,
    lookupCustomerId: async () => 'cus_TestWorkspace01',
    fetchImpl: createMeterFetch(calls),
  })

  const receipt = makeReceipt()
  const result = await settler.reportSettledUsage(receipt)

  const expectedKey = meterEventIdempotencyKey(receipt.usageId)
  assert.equal(result.status, 'emitted')
  assert.equal(result.identifier, expectedKey)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://api.stripe.com/v1/billing/meter_events')
  assert.equal(calls[0]?.headers.get('idempotency-key'), expectedKey)

  const params = new URLSearchParams(calls[0]?.body)
  assert.equal(params.get('event_name'), HOSTED_USAGE_STRIPE_METER_EVENT)
  assert.equal(params.get('identifier'), expectedKey)
  assert.equal(params.get('payload[stripe_customer_id]'), 'cus_TestWorkspace01')
  // Strictly emits authorizedChargedMicroUsd (250_000), NEVER platformMicroUsd (100_000)
  assert.equal(params.get('payload[value]'), '250000')
})

test('createStripeMeterSettler skips non-billable, subscription/BYOK, unconfigured, and unbound-customer receipts', async () => {
  const calls: Array<{ url: string; headers: Headers; body: string }> = []
  const fetchImpl = createMeterFetch(calls)

  const settler = createStripeMeterSettler({
    resolveStripeConfig: () => TEST_STRIPE_CONFIG,
    lookupCustomerId: async () => 'cus_TestWorkspace01',
    fetchImpl,
  })

  assert.equal(
    (await settler.reportSettledUsage(makeReceipt({ billingSource: 'subscription' }))).status,
    'skipped_non_billable',
  )
  assert.equal(
    (await settler.reportSettledUsage(makeReceipt({ billingSource: 'api_key' }))).status,
    'skipped_non_billable',
  )
  assert.equal(
    (await settler.reportSettledUsage(makeReceipt({ authorizedChargedMicroUsd: 0 }))).status,
    'skipped_non_billable',
  )

  const unconfigured = createStripeMeterSettler({
    resolveStripeConfig: () => null,
    lookupCustomerId: async () => 'cus_TestWorkspace01',
    fetchImpl,
  })
  assert.equal(
    (await unconfigured.reportSettledUsage(makeReceipt())).status,
    'skipped_not_configured',
  )

  const noCustomer = createStripeMeterSettler({
    resolveStripeConfig: () => TEST_STRIPE_CONFIG,
    lookupCustomerId: async () => null,
    fetchImpl,
  })
  assert.equal(
    (await noCustomer.reportSettledUsage(makeReceipt())).status,
    'skipped_no_customer',
  )

  assert.equal(calls.length, 0)
})

test('createStripeMeterSettler deduplicates concurrent in-flight emissions and isolates upstream/DB failures', async () => {
  const calls: Array<{ url: string; headers: Headers; body: string }> = []
  const settler = createStripeMeterSettler({
    resolveStripeConfig: () => TEST_STRIPE_CONFIG,
    lookupCustomerId: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return 'cus_TestWorkspace01'
    },
    fetchImpl: createMeterFetch(calls),
  })

  const receipt = makeReceipt({ usageId: 'usage_concurrent_01' })
  const [first, second] = await Promise.all([
    settler.reportSettledUsage(receipt),
    settler.reportSettledUsage(receipt),
  ])
  assert.equal(first.status, 'emitted')
  assert.equal(second.status, 'emitted')
  assert.equal(calls.length, 1)

  const failures: StripeMeterSettlementFailure[] = []
  const failingSettler = createStripeMeterSettler({
    resolveStripeConfig: () => TEST_STRIPE_CONFIG,
    lookupCustomerId: async () => 'cus_TestWorkspace01',
    fetchImpl: createMeterFetch([], 503),
    onFailure: (failure) => failures.push(failure),
  })

  const failed = await failingSettler.reportSettledUsage(makeReceipt({ usageId: 'usage_503' }))
  assert.equal(failed.status, 'failed_isolated')
  assert.equal(failed.errorCode, 'stripe_request_failed')
  assert.equal(failures.length, 1)
  assert.equal(failures[0]?.usageId, 'usage_503')
})

test('HostedUsageStore.settle invokes onSettled strictly after COMMIT and isolates hook errors', async () => {
  const workspaceId = '22222222-2222-4222-8222-222222222222'
  const timeline: string[] = []
  const settledReceipts: SettledUsageReceipt[] = []

  const mockPool = {
    async connect() {
      return {
        async query(sql: string) {
          if (sql === 'BEGIN') {
            timeline.push('BEGIN')
            return { rows: [], rowCount: 0 }
          }
          if (sql === 'COMMIT') {
            timeline.push('COMMIT')
            return { rows: [], rowCount: 0 }
          }
          if (sql === 'ROLLBACK') {
            timeline.push('ROLLBACK')
            return { rows: [], rowCount: 0 }
          }
          if (sql.includes('SELECT "workspaceId", state FROM hosted_usage')) {
            return { rows: [{ workspaceId, state: 'pending' }], rowCount: 1 }
          }
          if (sql.includes('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE')) {
            return {
              rows: [{
                id: 'usage_commit_01',
                workspaceId,
                model: 'test-model',
                billingSource: 'credits',
                state: 'pending',
                reservedFree: 0,
                reservedPurchased: 0,
                reservedUnpaid: 0,
                generationId: null,
                createdAt: new Date('2026-12-06T12:00:00.000Z'),
              }],
              rowCount: 1,
            }
          }
          if (sql.includes('hosted_allowances') && sql.includes('SELECT')) {
            return { rows: [{ free: 0, verified: true, plan: 100_000, purchased: 500_000 }], rowCount: 1 }
          }
          if (sql.includes('WITH grants AS MATERIALIZED')) {
            return { rows: [{ id: 'grant_1', remaining: 500_000 }], rowCount: 1 }
          }
          if (sql.includes('workspace_billing') && sql.includes('overageEnabled')) {
            return { rows: [], rowCount: 0 }
          }
          return { rows: [], rowCount: 1 }
        },
        on() {},
        off() {},
        release() {},
      }
    },
  } as unknown as Pool

  const store = new HostedUsageStore(mockPool, {
    metered: true,
    onSettled(receipt) {
      timeline.push('ON_SETTLED')
      settledReceipts.push(receipt)
      throw new Error('simulated post-commit hook error')
    },
  })

  await store.settle('usage_commit_01', 250_000, 100, 50)

  assert.deepEqual(timeline, ['BEGIN', 'COMMIT', 'ON_SETTLED'])
  assert.equal(settledReceipts.length, 1)
  assert.equal(settledReceipts[0]?.usageId, 'usage_commit_01')
  assert.equal(settledReceipts[0]?.workspaceId, workspaceId)
  assert.equal(settledReceipts[0]?.authorizedChargedMicroUsd, 250_000)
  assert.equal(settledReceipts[0]?.platformMicroUsd, 0)
})
