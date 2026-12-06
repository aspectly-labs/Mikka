import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateUsageByCategory,
  BILLING_USAGE_CATEGORIES,
  classifyUsageReceipt,
  STRIPE_METER_EVENT_NAMES,
  toStripeMeterEventInput,
  type UsageReceiptRecord,
} from './usage-categories'

test('classifyUsageReceipt separates model, machine, and review without spoofing', () => {
  assert.deepEqual([...BILLING_USAGE_CATEGORIES], ['model', 'machine', 'review'])
  assert.equal(classifyUsageReceipt({ id: 'call-1', model: 'anthropic/claude-opus', billingSource: 'credits' }), 'model')
  assert.equal(classifyUsageReceipt({ id: 'machine:e2b:11111111-1111-4111-8111-111111111111:0', model: 'machine/e2b-medium', billingSource: 'credits' }), 'machine')
  assert.equal(classifyUsageReceipt({ id: 'machine:run-1:chunk-1:0', model: 'machine/cloudflare-standard-1', billingSource: 'credits' }), 'machine')
  assert.equal(classifyUsageReceipt({ id: 'review:pr-42:1', model: 'anthropic/claude-sonnet', billingSource: 'credits' }), 'review')
  assert.equal(classifyUsageReceipt({ id: 'call-2', model: 'anthropic/claude-sonnet', usageTurnRef: 'code-review:repo:1' }), 'review')
  assert.equal(classifyUsageReceipt({ id: 'call-3', model: 'review/deep-audit', billingSource: 'credits' }), 'review')
  assert.equal(classifyUsageReceipt({ id: 'call-4', model: 'anthropic/claude-sonnet', reviewService: true }), 'review')

  // Spoofing protection: a custom API-key provider or non-machine id with a machine label stays `model`.
  assert.equal(classifyUsageReceipt({ id: 'machine:e2b:1:0', model: 'machine/e2b-medium', billingSource: 'api_key' }), 'model')
  assert.equal(classifyUsageReceipt({ id: 'call-not-machine', model: 'machine/cloudflare-standard-1', billingSource: 'credits' }), 'model')
  assert.equal(classifyUsageReceipt({ id: 'machine:run-1:0', model: 'machine/e2b-medium', billingSource: 'credits' }), 'model')
})

test('aggregateUsageByCategory separates model, machine, and review totals and preserves funding invariants', () => {
  const receipts: UsageReceiptRecord[] = [
    // Model: 120k cost, 70k platform-covered (e.g. overage OFF) -> 50k charged
    { id: 'call-1', model: 'anthropic/claude-sonnet', state: 'settled', billingSource: 'credits', costMicroUsd: 120_000, platformMicroUsd: 70_000, inputTokens: 1000, outputTokens: 200 },
    // Model: historical NULL funding -> fundingUnknown
    { id: 'call-legacy', model: 'anthropic/claude-sonnet', state: 'settled', billingSource: 'credits', costMicroUsd: 30_000, platformMicroUsd: null, inputTokens: 100, outputTokens: 50 },
    // Model: unpriced pending receipt -> unpricedReceipts
    { id: 'call-pending', model: 'anthropic/claude-sonnet', state: 'unknown', billingSource: 'credits', costMicroUsd: null, platformMicroUsd: null },
    // Failed hold -> ignored completely
    { id: 'call-failed', model: 'anthropic/claude-sonnet', state: 'failed', billingSource: 'credits', costMicroUsd: 99_999, platformMicroUsd: 0 },
    // Machine: E2B compute chunk (20k charged, 300s active)
    { id: 'machine:e2b:11111111-1111-4111-8111-111111111111:0', model: 'machine/e2b-medium', state: 'settled', billingSource: 'credits', costMicroUsd: 20_000, platformMicroUsd: 0, machineCompute: { activeSeconds: 300 }, inputTokens: 999 },
    // Machine: Cloudflare measured compute (15k charged, 12.5s provisioned)
    { id: 'machine:run-1:chunk-2:0', model: 'machine/cloudflare-standard-1', state: 'settled', billingSource: 'credits', costMicroUsd: 15_000, platformMicroUsd: 0, machineCompute: { provisionedMs: 12_500 } },
    // Review: independent code review call (40k charged)
    { id: 'review:pr-100:0', model: 'anthropic/claude-opus', state: 'settled', billingSource: 'credits', costMicroUsd: 40_000, platformMicroUsd: 0, inputTokens: 500, outputTokens: 150 },
  ]

  const summary = aggregateUsageByCategory(receipts)

  assert.deepEqual(summary.byCategory.model, {
    receipts: 3,
    unpricedReceipts: 1,
    costMicroUsd: 150_000,
    chargedMicroUsd: 50_000,
    coveredMicroUsd: 70_000,
    fundingUnknownMicroUsd: 30_000,
    inputTokens: 1100,
    outputTokens: 250,
    activeSeconds: 0,
  })
  assert.deepEqual(summary.byCategory.machine, {
    receipts: 2,
    unpricedReceipts: 0,
    costMicroUsd: 35_000,
    chargedMicroUsd: 35_000,
    coveredMicroUsd: 0,
    fundingUnknownMicroUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    activeSeconds: 312.5,
  })
  assert.deepEqual(summary.byCategory.review, {
    receipts: 1,
    unpricedReceipts: 0,
    costMicroUsd: 40_000,
    chargedMicroUsd: 40_000,
    coveredMicroUsd: 0,
    fundingUnknownMicroUsd: 0,
    inputTokens: 500,
    outputTokens: 150,
    activeSeconds: 0,
  })

  assert.equal(summary.totals.costMicroUsd, 225_000)
  assert.equal(summary.totals.chargedMicroUsd, 125_000)
  assert.equal(summary.totals.coveredMicroUsd, 70_000)
  assert.equal(summary.totals.fundingUnknownMicroUsd, 30_000)
  assert.equal(
    summary.totals.chargedMicroUsd + summary.totals.coveredMicroUsd + summary.totals.fundingUnknownMicroUsd,
    summary.totals.costMicroUsd,
  )
})

test('toStripeMeterEventInput routes each category to its own Stripe Billing Meter and skips non-chargeable rows', () => {
  const customerId = 'cus_MikkaCategory1'
  const settledAt = new Date('2026-12-06T15:00:00Z')

  assert.deepEqual(
    toStripeMeterEventInput({ id: 'call-1', model: 'anthropic/claude-sonnet', state: 'settled', billingSource: 'credits', costMicroUsd: 120_000, platformMicroUsd: 70_000, settledAt }, customerId),
    { usageId: 'call-1', customerId, eventName: STRIPE_METER_EVENT_NAMES.model, value: 50_000, occurredAt: settledAt },
  )
  assert.deepEqual(
    toStripeMeterEventInput({ id: 'machine:e2b:11111111-1111-4111-8111-111111111111:0', model: 'machine/e2b-medium', state: 'settled', billingSource: 'credits', costMicroUsd: 20_000, platformMicroUsd: 0 }, customerId),
    { usageId: 'machine:e2b:11111111-1111-4111-8111-111111111111:0', customerId, eventName: STRIPE_METER_EVENT_NAMES.machine, value: 20_000 },
  )
  assert.deepEqual(
    toStripeMeterEventInput({ id: 'review:pr-7:0', model: 'anthropic/claude-opus', state: 'settled', billingSource: 'credits', costMicroUsd: 40_000, platformMicroUsd: 0 }, customerId),
    { usageId: 'review:pr-7:0', customerId, eventName: STRIPE_METER_EVENT_NAMES.review, value: 40_000 },
  )

  // Non-chargeable rows fail closed to null (never double-billed or mis-metered).
  assert.equal(toStripeMeterEventInput({ id: 'free-1', model: 'anthropic/claude-haiku', state: 'settled', billingSource: 'credits', costMicroUsd: 5_000, platformMicroUsd: 5_000 }, customerId), null)
  assert.equal(toStripeMeterEventInput({ id: 'legacy-1', model: 'anthropic/claude-haiku', state: 'settled', billingSource: 'credits', costMicroUsd: 5_000, platformMicroUsd: null }, customerId), null)
  assert.equal(toStripeMeterEventInput({ id: 'byok-1', model: 'anthropic/claude-sonnet', state: 'settled', billingSource: 'api_key', costMicroUsd: 5_000, platformMicroUsd: 0 }, customerId), null)
  assert.equal(toStripeMeterEventInput({ id: 'sub-1', model: 'anthropic/claude-sonnet', state: 'settled', billingSource: 'subscription', costMicroUsd: 5_000, platformMicroUsd: 0 }, customerId), null)
  assert.equal(toStripeMeterEventInput({ id: 'fail-1', model: 'anthropic/claude-sonnet', state: 'failed', billingSource: 'credits', costMicroUsd: 5_000, platformMicroUsd: 0 }, customerId), null)
  assert.equal(toStripeMeterEventInput({ id: 'pending-1', model: 'anthropic/claude-sonnet', state: 'unknown', billingSource: 'credits', costMicroUsd: null, platformMicroUsd: null }, customerId), null)
})
