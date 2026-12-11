import assert from 'node:assert/strict'
import test from 'node:test'
import { MICRO_USD_PER_POINT } from '@/lib/abuse/policy'
import type { StripeConfig } from './stripe'
import { creditGrantIdempotencyKey, meterEventIdempotencyKey, voidCreditGrantIdempotencyKey } from './stripe-meters'
import { createBillingMeterFacade, type BillingMeterFailure } from './stripe-meters-facade'

const config: StripeConfig = {
  secretKey: 'sk_test_facade_synthetic',
  teamPriceId: null,
  webhookSecret: null,
}

const workspaceId = '22222222-2222-4222-8222-222222222222'
const customerId = 'cus_FacadeTest1'

function meterResponse(usageId: string, value: number) {
  return {
    object: 'billing.meter_event',
    identifier: meterEventIdempotencyKey(usageId),
    event_name: 'mikka_model_usage_micro_usd',
    timestamp: 1_796_600_000,
    payload: { stripe_customer_id: customerId, value: String(value) },
    livemode: false,
  }
}

test('skips cleanly when unconfigured, missing customer, or zero usage without issuing HTTP calls', async () => {
  let networkCalls = 0
  const fetchImpl = (async () => {
    networkCalls++
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch

  const disabled = createBillingMeterFacade({ config: null, fetchImpl })
  assert.deepEqual(
    await disabled.recordUsageMeter({ usageId: 'u-1', customerId, eventName: 'mikka_model_usage_micro_usd', value: 100 }),
    { status: 'skipped', reason: 'not_configured', idempotencyKey: meterEventIdempotencyKey('u-1') },
  )
  assert.deepEqual(await disabled.readCreditBalance(customerId), { status: 'skipped', reason: 'not_configured', idempotencyKey: null })

  const active = createBillingMeterFacade({ config, fetchImpl })
  assert.deepEqual(
    await active.recordUsageMeter({ usageId: 'u-2', customerId: null, eventName: 'mikka_model_usage_micro_usd', value: 100 }),
    { status: 'skipped', reason: 'missing_customer', idempotencyKey: meterEventIdempotencyKey('u-2') },
  )
  assert.deepEqual(
    await active.recordUsageMeter({ usageId: 'u-3', customerId, eventName: 'mikka_model_usage_micro_usd', value: 0 }),
    { status: 'skipped', reason: 'zero_amount', idempotencyKey: meterEventIdempotencyKey('u-3') },
  )
  assert.equal(networkCalls, 0)
})

test('deduplicates concurrent in-flight calls sharing the same deterministic idempotency key', async () => {
  let networkCalls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const fetchImpl = (async () => {
    networkCalls++
    await gate
    return new Response(JSON.stringify(meterResponse('dup-1', 50_000)), { status: 200 })
  }) as unknown as typeof fetch

  const facade = createBillingMeterFacade({ config, fetchImpl })
  const p1 = facade.recordUsageMeter({ usageId: 'dup-1', customerId, eventName: 'mikka_model_usage_micro_usd', value: 50_000 })
  const p2 = facade.recordUsageMeter({ usageId: 'dup-1', customerId, eventName: 'mikka_model_usage_micro_usd', value: 50_000 })
  release()
  const [r1, r2] = await Promise.all([p1, p2])

  assert.equal(networkCalls, 1)
  assert.equal(r1.status, 'sent')
  assert.equal(r2.status, 'sent')
  assert.equal(r1.idempotencyKey, meterEventIdempotencyKey('dup-1'))
})

test('isolates HTTP, transport, validation, and observer errors without throwing into the main path', async () => {
  const failures: BillingMeterFailure[] = []
  const failingFetch = (async () => new Response('{"error":{"message":"sensitive_body"}}', { status: 503 })) as unknown as typeof fetch
  const facade = createBillingMeterFacade({
    config,
    fetchImpl: failingFetch,
    onError(failure) {
      failures.push(failure)
      throw new Error('observer crash must be swallowed')
    },
  })

  const httpFailure = await facade.recordUsageMeter({ usageId: 'err-1', customerId, eventName: 'mikka_model_usage_micro_usd', value: 100 })
  assert.deepEqual(httpFailure, {
    status: 'failed',
    idempotencyKey: meterEventIdempotencyKey('err-1'),
    code: 'stripe_request_failed',
    errorName: 'StripeBillingError',
    statusCode: 503,
  })
  assert.equal(failures.length, 1)
  assert.equal(failures[0].operation, 'meter_events.create')

  const invalidInput = await facade.voidCreditGrant({ grantId: '../bad', reason: 'refund:1' })
  assert.equal(invalidInput.status, 'failed')
  assert.equal(invalidInput.code, 'invalid_input')
})

test('background dispatch returns synchronously without blocking the hot path and completes asynchronously', async () => {
  const scheduled: Array<() => Promise<void>> = []
  const fetchImpl = (async (url: string) => {
    if (url.includes('credit_grants') && url.endsWith('/void')) {
      return new Response(JSON.stringify({
        id: 'credgr_test_99',
        object: 'billing.credit_grant',
        customer: customerId,
        category: 'paid',
        amount: { type: 'monetary', monetary: { currency: 'usd', value: 1000 } },
        voided_at: 1_796_600_100,
      }), { status: 200 })
    }
    if (url.includes('credit_grants')) {
      return new Response(JSON.stringify({
        id: 'credgr_test_99',
        object: 'billing.credit_grant',
        customer: customerId,
        category: 'paid',
        amount: { type: 'monetary', monetary: { currency: 'usd', value: 1000 } },
      }), { status: 200 })
    }
    if (url.includes('credit_balance_summary')) {
      return new Response(JSON.stringify({
        object: 'billing.credit_balance_summary',
        customer: customerId,
        balances: [{
          available_balance: { type: 'monetary', monetary: { currency: 'usd', value: 500 } },
          ledger_balance: { type: 'monetary', monetary: { currency: 'usd', value: 500 } },
        }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify(meterResponse('bg-1', 12_000)), { status: 200 })
  }) as unknown as typeof fetch

  const facade = createBillingMeterFacade({
    config,
    fetchImpl,
    schedule: task => { scheduled.push(task) },
  })

  const meterBg = facade.recordUsageMeterBackground({ usageId: 'bg-1', customerId, eventName: 'mikka_model_usage_micro_usd', value: 12_000 })
  assert.equal(meterBg.scheduled, true)
  assert.equal(meterBg.idempotencyKey, meterEventIdempotencyKey('bg-1'))

  const grantBg = facade.issueCreditGrantBackground({
    workspaceId,
    customerId,
    bucket: 'purchased',
    externalId: 'cs_bg_1',
    name: 'Top-up',
    amountCents: 1000,
  })
  assert.equal(grantBg.scheduled, true)
  assert.equal(grantBg.idempotencyKey, creditGrantIdempotencyKey(workspaceId, 'purchased', 'cs_bg_1'))

  const voidBg = facade.voidCreditGrantBackground({ grantId: 'credgr_test_99', reason: 'refund:re_99' })
  assert.equal(voidBg.scheduled, true)
  assert.equal(voidBg.idempotencyKey, voidCreditGrantIdempotencyKey('credgr_test_99', 'refund:re_99'))

  // Nothing ran synchronously; running scheduled tasks completes all 3.
  assert.equal(scheduled.length, 3)
  await Promise.all(scheduled.map(task => task()))
  if (meterBg.scheduled) assert.equal((await meterBg.completion).status, 'sent')
  if (grantBg.scheduled) assert.equal((await grantBg.completion).status, 'sent')
  if (voidBg.scheduled) assert.equal((await voidBg.completion).status, 'sent')

  const bal = await facade.readCreditBalance(customerId)
  assert.equal(bal.status, 'sent')
  if (bal.status === 'sent') {
    assert.equal(bal.value.availableMicroUsd, 500 * MICRO_USD_PER_POINT)
  }
})
