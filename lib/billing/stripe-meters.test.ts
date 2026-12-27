import assert from 'node:assert/strict'
import test from 'node:test'
import { StripeRequestError, type StripeConfig } from './stripe'
import { emitStripeMeterEvent, StripeBillingError } from './stripe-meters'

const config: StripeConfig = {
  secretKey: 'sk_test_synthetic',
  teamPriceId: null,
  webhookSecret: null,
}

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
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
    const body = typeof responseBody === 'function' ? responseBody(form) : responseBody
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

test('emitStripeMeterEvent sends deterministic identifier, Idempotency-Key, and validated payload', async () => {
  const occurredAt = new Date('2026-12-06T12:00:00.000Z')
  const { fetchImpl, calls } = captureFetch((form: URLSearchParams) => ({
    object: 'billing.meter_event',
    identifier: form.get('identifier') ?? '',
    event_name: 'mikka_hosted_usage_micro_usd',
    timestamp: Math.floor(occurredAt.getTime() / 1000),
    payload: { stripe_customer_id: customerId, value: '25000' },
    livemode: false,
  }))
  const first = await emitStripeMeterEvent(config, {
    usageId: 'receipt-42',
    customerId,
    eventName: 'mikka_hosted_usage_micro_usd',
    value: 25_000,
    occurredAt,
  }, fetchImpl)
  const repeat = await emitStripeMeterEvent(config, {
    usageId: 'receipt-42',
    customerId,
    eventName: 'mikka_hosted_usage_micro_usd',
    value: 25_000,
    occurredAt,
  }, fetchImpl)
  const distinct = await emitStripeMeterEvent(config, {
    usageId: 'receipt-43',
    customerId,
    eventName: 'mikka_hosted_usage_micro_usd',
    value: 25_000,
    occurredAt,
  }, fetchImpl)

  assert.match(first.identifier, /^mikka_meter_[a-f0-9]{32}$/)
  assert.equal(repeat.identifier, first.identifier)
  assert.notEqual(distinct.identifier, first.identifier)
  assert.equal(calls.length, 3)
  assert.equal(calls[0].url, 'https://api.stripe.com/v1/billing/meter_events')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers['idempotency-key'], first.identifier)
  const form = new URLSearchParams(calls[0].body ?? '')
  assert.equal(form.get('event_name'), 'mikka_hosted_usage_micro_usd')
  assert.equal(form.get('identifier'), first.identifier)
  assert.equal(form.get('payload[stripe_customer_id]'), customerId)
  assert.equal(form.get('payload[value]'), '25000')
  assert.equal(form.get('timestamp'), String(Math.floor(occurredAt.getTime() / 1000)))
})

test('fail-closed validation and error-cause hygiene across config, inputs, HTTP errors, and transport errors', async () => {
  await assert.rejects(
    emitStripeMeterEvent(null, { usageId: 'u1', customerId, eventName: 'mikka_usage', value: 1 }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'billing_not_configured',
  )

  await assert.rejects(
    emitStripeMeterEvent(config, { usageId: 'u1', customerId: 'not_a_customer', eventName: 'mikka_usage', value: 1 }),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'invalid_input' && error.cause !== undefined,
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
    emitStripeMeterEvent(config, { usageId: 'u1', customerId, eventName: 'mikka_usage', value: 10 }, transportFetch),
    (error: unknown) => error instanceof StripeBillingError && error.code === 'stripe_request_failed' && error.cause === transportErr,
  )
})
