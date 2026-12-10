import assert from 'node:assert/strict'
import test from 'node:test'
import { MICRO_USD_PER_POINT } from '@/lib/abuse/policy'
import { StripeRequestError, type StripeConfig } from './stripe'
import {
  createStripeCreditGrant,
  creditGrantIdempotencyKey,
  emitStripeMeterEvent,
  mapStripeCreditBalanceToMicroUsd,
  meterEventIdempotencyKey,
  readStripeCreditBalanceMicroUsd,
  StripeBillingError,
  voidCreditGrantIdempotencyKey,
  voidStripeCreditGrant,
} from './stripe-meters'

const config: StripeConfig = {
  secretKey: 'sk_test_synthetic',
  teamPriceId: null,
  webhookSecret: null,
}

const workspaceId = '11111111-1111-4111-8111-111111111111'
const customerId = 'cus_MikkaTest123'

function captureFetch(responseBody: unknown, status = 200) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | null }> = []
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : null,
    })
    return new Response(JSON.stringify(responseBody), { status })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

test('idempotency keys are deterministic, bounded, and isolated by operation and inputs', () => {
  const k1 = meterEventIdempotencyKey('usage-receipt-1')
  const k2 = meterEventIdempotencyKey('usage-receipt-1')
  const k3 = meterEventIdempotencyKey('usage-receipt-2')
  assert.equal(k1, k2)
  assert.notEqual(k1, k3)
  assert.match(k1, /^mikka_meter_[a-f0-9]{32}$/)

  const g1 = creditGrantIdempotencyKey(workspaceId, 'plan', 'inv_123')
  const g2 = creditGrantIdempotencyKey(workspaceId, 'purchased', 'inv_123')
  assert.notEqual(g1, g2)
  assert.match(g1, /^mikka_grant_[a-f0-9]{32}$/)

  const v1 = voidCreditGrantIdempotencyKey('credgr_test_abc123', 'refund:re_1')
  assert.match(v1, /^mikka_void_[a-f0-9]{32}$/)
})

test('emitStripeMeterEvent sends deterministic identifier, Idempotency-Key, and validated payload', async () => {
  const expectedId = meterEventIdempotencyKey('receipt-42')
  const occurredAt = new Date('2026-12-06T12:00:00.000Z')
  const { fetchImpl, calls } = captureFetch({
    object: 'billing.meter_event',
    identifier: expectedId,
    event_name: 'mikka_hosted_usage_micro_usd',
    timestamp: Math.floor(occurredAt.getTime() / 1000),
    payload: { stripe_customer_id: customerId, value: '25000' },
    livemode: false,
  })
  const event = await emitStripeMeterEvent(config, {
    usageId: 'receipt-42',
    customerId,
    eventName: 'mikka_hosted_usage_micro_usd',
    value: 25_000,
    occurredAt,
  }, fetchImpl)

  assert.equal(event.identifier, expectedId)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.stripe.com/v1/billing/meter_events')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers['idempotency-key'], expectedId)
  const form = new URLSearchParams(calls[0].body ?? '')
  assert.equal(form.get('event_name'), 'mikka_hosted_usage_micro_usd')
  assert.equal(form.get('identifier'), expectedId)
  assert.equal(form.get('payload[stripe_customer_id]'), customerId)
  assert.equal(form.get('payload[value]'), '25000')
  assert.equal(form.get('timestamp'), String(Math.floor(occurredAt.getTime() / 1000)))
})

test('createStripeCreditGrant and voidStripeCreditGrant enforce metered scope, metadata, and idempotency', async () => {
  const grantResponse = {
    id: 'credgr_test_Grant1',
    object: 'billing.credit_grant',
    customer: customerId,
    category: 'paid',
    amount: { type: 'monetary', monetary: { currency: 'usd', value: 2000 } },
    effective_at: 1_796_515_200,
    expires_at: 1_828_051_200,
    voided_at: null,
    priority: 10,
    metadata: { mikka_workspace_id: workspaceId, mikka_bucket: 'plan', mikka_external_id: 'inv_1' },
  }
  const { fetchImpl: createFetch, calls: createCalls } = captureFetch(grantResponse)
  const grant = await createStripeCreditGrant(config, {
    workspaceId,
    customerId,
    bucket: 'plan',
    externalId: 'inv_1',
    name: 'Pro monthly allowance',
    amountCents: 2000,
    effectiveAt: new Date(1_796_515_200 * 1000),
    expiresAt: new Date(1_828_051_200 * 1000),
    priority: 10,
  }, createFetch)

  assert.equal(grant.id, 'credgr_test_Grant1')
  assert.equal(createCalls[0].url, 'https://api.stripe.com/v1/billing/credit_grants')
  assert.equal(createCalls[0].headers['idempotency-key'], creditGrantIdempotencyKey(workspaceId, 'plan', 'inv_1'))
  const form = new URLSearchParams(createCalls[0].body ?? '')
  assert.equal(form.get('category'), 'paid')
  assert.equal(form.get('amount[monetary][value]'), '2000')
  assert.equal(form.get('applicability_config[scope][price_type]'), 'metered')
  assert.equal(form.get('metadata[mikka_workspace_id]'), workspaceId)

  const { fetchImpl: voidFetch, calls: voidCalls } = captureFetch({ ...grantResponse, voided_at: 1_796_600_000 })
  const voided = await voidStripeCreditGrant(config, { grantId: 'credgr_test_Grant1', reason: 'refund:re_1' }, voidFetch)
  assert.equal(voided.voided_at, 1_796_600_000)
  assert.equal(voidCalls[0].url, 'https://api.stripe.com/v1/billing/credit_grants/credgr_test_Grant1/void')
  assert.equal(voidCalls[0].headers['idempotency-key'], voidCreditGrantIdempotencyKey('credgr_test_Grant1', 'refund:re_1'))
})

test('readStripeCreditBalanceMicroUsd filters metered scope and maps USD cents to micro-USD', async () => {
  const { fetchImpl, calls } = captureFetch({
    object: 'billing.credit_balance_summary',
    customer: customerId,
    balances: [
      {
        available_balance: { type: 'monetary', monetary: { currency: 'usd', value: 1250 } },
        ledger_balance: { type: 'monetary', monetary: { currency: 'usd', value: 1500 } },
      },
      {
        available_balance: { type: 'monetary', monetary: { currency: 'eur', value: 999 } },
        ledger_balance: { type: 'monetary', monetary: { currency: 'eur', value: 999 } },
      },
    ],
  })
  const balance = await readStripeCreditBalanceMicroUsd(config, customerId, fetchImpl)
  assert.equal(calls[0].method, 'GET')
  assert.match(calls[0].url, /billing\/credit_balance_summary\?/)
  assert.match(calls[0].url, /customer=cus_MikkaTest123/)
  assert.match(calls[0].url, /filter%5Bapplicability_scope%5D%5Bprice_type%5D=metered/)
  assert.deepEqual(balance, {
    customerId,
    currency: 'usd',
    availableMicroUsd: 1250 * MICRO_USD_PER_POINT,
    ledgerMicroUsd: 1500 * MICRO_USD_PER_POINT,
  })
})

test('fail-closed validation and error-cause hygiene across config, inputs, HTTP errors, and malformed responses', async () => {
  await assert.rejects(
    emitStripeMeterEvent(null, { usageId: 'u1', customerId, eventName: 'mikka_usage', value: 1 }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'billing_not_configured',
  )

  await assert.rejects(
    emitStripeMeterEvent(config, { usageId: 'u1', customerId: 'not_a_customer', eventName: 'mikka_usage', value: 1 }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_input' && error.cause !== undefined,
  )

  await assert.rejects(
    createStripeCreditGrant(config, {
      workspaceId,
      customerId,
      bucket: 'purchased',
      externalId: 'cs_1',
      name: 'Invalid window',
      amountCents: 500,
      effectiveAt: new Date('2026-12-10T00:00:00Z'),
      expiresAt: new Date('2026-12-09T00:00:00Z'),
    }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_input' && error.cause !== undefined,
  )

  await assert.rejects(
    voidStripeCreditGrant(config, { grantId: '../other', reason: 'r' }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_input',
  )

  const { fetchImpl: failingFetch } = captureFetch({ error: { message: 'secret_stripe_detail' } }, 502)
  await assert.rejects(
    emitStripeMeterEvent(config, { usageId: 'u1', customerId, eventName: 'mikka_usage', value: 10 }, failingFetch),
    (error: unknown) =>
      error instanceof StripeBillingError
      && error.code === 'stripe_request_failed'
      && error.status === 502
      && error.cause instanceof StripeRequestError
      && !error.message.includes('secret_stripe_detail'),
  )

  const transportErr = new TypeError('network down')
  const transportFetch = (async () => { throw transportErr }) as unknown as typeof fetch
  await assert.rejects(
    readStripeCreditBalanceMicroUsd(config, customerId, transportFetch),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'stripe_request_failed' && error.cause === transportErr,
  )

  assert.throws(
    () => mapStripeCreditBalanceToMicroUsd({ object: 'billing.credit_balance_summary', customer: customerId, balances: [] }, 'eur' as 'usd'),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_input' && error.cause !== undefined,
  )

  assert.throws(
    () => mapStripeCreditBalanceToMicroUsd({ object: 'billing.credit_balance_summary', customer: customerId, balances: [{ available_balance: { type: 'monetary', monetary: { currency: 'usd', value: -5 } }, ledger_balance: { type: 'monetary', monetary: { currency: 'usd', value: 0 } } }] }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_response' && error.cause !== undefined,
  )
})
