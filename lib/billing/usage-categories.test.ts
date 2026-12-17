import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateUsageCategoryBuckets,
  classifyUsageReceipt,
  type UsageCategoryBucketRow,
} from './usage-categories'
import {
  readBillingManagementUsageCategories,
  readGovernanceUsageCategories,
} from './usage-categories-query'

test('classifyUsageReceipt separates model, machine, and review without spoofing', () => {
  assert.equal(
    classifyUsageReceipt({ id: 'call-1', model: 'anthropic/claude-opus', billingSource: 'credits' }),
    'model',
  )
  assert.equal(
    classifyUsageReceipt({
      id: 'machine:e2b:11111111-1111-4111-8111-111111111111:0',
      model: 'machine/e2b-medium',
      billingSource: 'credits',
    }),
    'machine',
  )
  assert.equal(
    classifyUsageReceipt({
      id: 'machine:run-1:chunk-1:0',
      model: 'machine/cloudflare-standard-3',
      billingSource: 'credits',
    }),
    'machine',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'review:pr-42:1', model: 'anthropic/claude-sonnet', billingSource: 'credits' }),
    'review',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'call-2', model: 'anthropic/claude-sonnet', usageTurnRef: 'code-review:repo:1' }),
    'review',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'call-3', model: 'review/deep-audit', billingSource: 'credits' }),
    'review',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'call-4', model: 'anthropic/claude-sonnet', reviewService: true }),
    'review',
  )

  // Anti-spoofing: external sources, non-machine IDs, or mismatched provider prefixes stay `model`.
  assert.equal(
    classifyUsageReceipt({ id: 'machine:e2b:1:0', model: 'machine/e2b-medium', billingSource: 'api_key' }),
    'model',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'machine:run-1:0', model: 'machine/cloudflare-standard-1', billingSource: 'subscription' }),
    'model',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'call-not-machine', model: 'machine/cloudflare-standard-1', billingSource: 'credits' }),
    'model',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'machine:run-1:0', model: 'machine/e2b-medium', billingSource: 'credits' }),
    'model',
  )
  assert.equal(
    classifyUsageReceipt({ id: 'machine:e2b:run-1:0', model: 'machine/cloudflare-standard-1', billingSource: 'credits' }),
    'model',
  )
})

test('aggregateUsageCategoryBuckets enforces 3-category separation and funding conservation', () => {
  const rows: UsageCategoryBucketRow[] = [
    {
      id: '',
      model: 'anthropic/claude-sonnet',
      state: 'settled',
      billingSource: 'credits',
      receipts: 2,
      unpricedReceipts: 0,
      costMicroUsd: 150_000,
      chargedMicroUsd: 50_000,
      coveredMicroUsd: 70_000,
      fundingUnknownMicroUsd: 30_000,
      inputTokens: 1_100,
      outputTokens: 250,
      activeSeconds: 99, // ignored for model
    },
    {
      id: '',
      model: 'anthropic/claude-sonnet',
      state: 'unknown',
      billingSource: 'credits',
      receipts: 1,
      unpricedReceipts: 1,
      costMicroUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
    {
      id: '',
      model: 'anthropic/claude-sonnet',
      state: 'failed',
      billingSource: 'credits',
      receipts: 3,
      costMicroUsd: 999_999,
      inputTokens: 500,
      outputTokens: 500,
    },
    {
      id: 'machine:e2b:',
      model: 'machine/e2b-medium',
      state: 'settled',
      billingSource: 'credits',
      receipts: 2,
      unpricedReceipts: 0,
      costMicroUsd: 80_000,
      chargedMicroUsd: 80_000,
      coveredMicroUsd: 0,
      fundingUnknownMicroUsd: 0,
      inputTokens: 999, // ignored for machine
      outputTokens: 999, // ignored for machine
      activeSeconds: 600,
    },
    {
      id: 'review:',
      model: 'anthropic/claude-opus',
      state: 'settled',
      billingSource: 'credits',
      receipts: 1,
      unpricedReceipts: 0,
      costMicroUsd: 40_000,
      chargedMicroUsd: 30_000,
      coveredMicroUsd: 10_000,
      fundingUnknownMicroUsd: 0,
      inputTokens: 800,
      outputTokens: 120,
      activeSeconds: 12, // ignored for review
    },
  ]

  const summary = aggregateUsageCategoryBuckets(
    rows.map(row => ({ category: classifyUsageReceipt(row), row })),
  )

  assert.deepEqual(Object.keys(summary.byCategory), ['model', 'machine', 'review'])
  assert.deepEqual(summary.byCategory.model, {
    receipts: 3,
    unpricedReceipts: 1,
    costMicroUsd: 150_000,
    chargedMicroUsd: 50_000,
    coveredMicroUsd: 70_000,
    fundingUnknownMicroUsd: 30_000,
    inputTokens: 1_100,
    outputTokens: 250,
    activeSeconds: 0,
  })
  assert.deepEqual(summary.byCategory.machine, {
    receipts: 2,
    unpricedReceipts: 0,
    costMicroUsd: 80_000,
    chargedMicroUsd: 80_000,
    coveredMicroUsd: 0,
    fundingUnknownMicroUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    activeSeconds: 600,
  })
  assert.deepEqual(summary.byCategory.review, {
    receipts: 1,
    unpricedReceipts: 0,
    costMicroUsd: 40_000,
    chargedMicroUsd: 30_000,
    coveredMicroUsd: 10_000,
    fundingUnknownMicroUsd: 0,
    inputTokens: 800,
    outputTokens: 120,
    activeSeconds: 0,
  })
  assert.deepEqual(summary.totals, {
    receipts: 6,
    unpricedReceipts: 1,
    costMicroUsd: 270_000,
    chargedMicroUsd: 160_000,
    coveredMicroUsd: 80_000,
    fundingUnknownMicroUsd: 30_000,
    inputTokens: 1_900,
    outputTokens: 370,
    activeSeconds: 600,
  })
  assert.equal(
    summary.totals.chargedMicroUsd + summary.totals.coveredMicroUsd + summary.totals.fundingUnknownMicroUsd,
    summary.totals.costMicroUsd,
  )
})

test('readBillingManagementUsageCategories and readGovernanceUsageCategories wire parameterized SQL into 3-category summaries', async () => {
  const calls: Array<{ text: string; values: readonly unknown[] | undefined }> = []
  const mockRows: UsageCategoryBucketRow[] = [
    {
      id: '',
      model: 'machine/cloudflare-standard-1', // non-machine ID -> anti-spoofed to model
      state: 'settled',
      billingSource: 'credits',
      receipts: 1,
      unpricedReceipts: 0,
      costMicroUsd: 10_000,
      coveredMicroUsd: 0,
      fundingUnknownMicroUsd: 0,
      inputTokens: 200,
      outputTokens: 50,
      activeSeconds: 0,
    },
    {
      id: 'machine:',
      model: 'machine/cloudflare-standard-3',
      state: 'settled',
      billingSource: 'credits',
      receipts: 2,
      unpricedReceipts: 0,
      costMicroUsd: 33_334,
      coveredMicroUsd: 0,
      fundingUnknownMicroUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      activeSeconds: 300,
    },
    {
      id: '',
      model: 'anthropic/claude-sonnet',
      usageTurnRef: 'review:',
      state: 'settled',
      billingSource: 'credits',
      receipts: 1,
      unpricedReceipts: 0,
      costMicroUsd: 25_000,
      coveredMicroUsd: 5_000,
      fundingUnknownMicroUsd: 0,
      inputTokens: 600,
      outputTokens: 150,
      activeSeconds: 0,
    },
  ]

  const queryable = {
    async query<R>(text: string, values?: readonly unknown[]) {
      calls.push({ text, values })
      return { rows: mockRows as unknown as R[] }
    },
  }

  const start = new Date('2026-12-01T00:00:00.000Z')
  const end = new Date('2027-01-01T00:00:00.000Z')
  const wsId = '11111111-1111-4111-8111-111111111111'

  const billingSummary = await readBillingManagementUsageCategories(queryable, {
    start,
    end,
    isOrganization: false,
    accountId: wsId,
    usageIds: [wsId],
  })
  assert.equal(billingSummary.byCategory.model.costMicroUsd, 10_000)
  assert.equal(billingSummary.byCategory.machine.costMicroUsd, 33_334)
  assert.equal(billingSummary.byCategory.machine.activeSeconds, 300)
  assert.equal(billingSummary.byCategory.review.chargedMicroUsd, 20_000)
  assert.equal(billingSummary.byCategory.review.coveredMicroUsd, 5_000)
  assert.equal(billingSummary.totals.costMicroUsd, 68_334)
  assert.match(calls[0]!.text, /state <> 'failed'/)
  assert.match(calls[0]!.text, /COALESCE\("billingSource", 'credits'\) = 'credits'/)
  assert.deepEqual(calls[0]!.values, [start, end, false, wsId, [wsId]])

  const governanceSummary = await readGovernanceUsageCategories(queryable, {
    workspaceId: wsId,
    from: start,
    to: end,
  })
  assert.equal(governanceSummary.totals.costMicroUsd, 68_334)
  assert.match(calls[1]!.text, /state = 'settled'/)
  assert.match(calls[1]!.text, /"workspaceId" = \$1/)
  assert.deepEqual(calls[1]!.values, [wsId, start, end])
})
