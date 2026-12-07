import { parseMachineLedgerLabel } from '@/lib/cloud-computer/machine-pricing'

/**
 * Canonical 3-category billing & usage contract (#4074, #2506):
 * separates model inference, cloud machine compute, and independent review services
 * across classification and production read aggregation.
 */
const BILLING_USAGE_CATEGORIES = ['model', 'machine', 'review'] as const
type BillingUsageCategory = (typeof BILLING_USAGE_CATEGORIES)[number]

export interface UsageCategoryBucketRow {
  id?: string | null
  model: string
  state?: 'pending' | 'unknown' | 'settled' | 'failed' | string | null
  billingSource?: 'credits' | 'subscription' | 'api_key' | string | null
  usageTurnRef?: string | null
  reviewService?: boolean | null
  receipts: number | string
  unpricedReceipts?: number | string | null
  costMicroUsd?: number | string | null
  chargedMicroUsd?: number | string | null
  coveredMicroUsd?: number | string | null
  fundingUnknownMicroUsd?: number | string | null
  inputTokens?: number | string | null
  outputTokens?: number | string | null
  activeSeconds?: number | string | null
}

interface CategoryUsageTotals {
  receipts: number
  unpricedReceipts: number
  costMicroUsd: number
  chargedMicroUsd: number
  coveredMicroUsd: number
  fundingUnknownMicroUsd: number
  inputTokens: number
  outputTokens: number
  activeSeconds: number
}

export interface CategorizedUsageSummary {
  byCategory: Record<BillingUsageCategory, CategoryUsageTotals>
  totals: CategoryUsageTotals
}

function emptyTotals(): CategoryUsageTotals {
  return {
    receipts: 0,
    unpricedReceipts: 0,
    costMicroUsd: 0,
    chargedMicroUsd: 0,
    coveredMicroUsd: 0,
    fundingUnknownMicroUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    activeSeconds: 0,
  }
}

function nonNegativeInt(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function nonNegativeFloat(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function isCreditsSource(source: string | null | undefined): boolean {
  return source !== 'subscription' && source !== 'api_key'
}

function isMachineReceipt(
  receipt: Pick<UsageCategoryBucketRow, 'id' | 'model' | 'billingSource'>,
): boolean {
  if (!isCreditsSource(receipt.billingSource)) return false
  const id = receipt.id ?? ''
  if (!id.startsWith('machine:')) return false
  const identity = parseMachineLedgerLabel(receipt.model)
  if (!identity) return false
  return (identity.provider === 'e2b') === id.startsWith('machine:e2b:')
}

function isReviewReceipt(
  receipt: Pick<UsageCategoryBucketRow, 'id' | 'model' | 'usageTurnRef' | 'reviewService'>,
): boolean {
  if (receipt.reviewService === true) return true
  const id = receipt.id ?? ''
  if (id.startsWith('review:') || id.startsWith('code-review:')) return true
  const turnRef = receipt.usageTurnRef ?? ''
  if (turnRef.startsWith('review:') || turnRef.startsWith('code-review:')) return true
  return receipt.model.startsWith('review/') || receipt.model.startsWith('code-review/')
}

/**
 * Classifies a `hosted_usage` receipt or SQL bucket into one of the 3 billing categories:
 * - `machine`: E2B / Cloudflare cloud machine compute (id + SKU label verified, credits source only)
 * - `review`: independent code/PR review service receipts
 * - `model`: model inference / token receipts (default)
 */
export function classifyUsageReceipt(
  receipt: Pick<UsageCategoryBucketRow, 'id' | 'model' | 'billingSource' | 'usageTurnRef' | 'reviewService'>,
): BillingUsageCategory {
  if (isMachineReceipt(receipt)) return 'machine'
  if (isReviewReceipt(receipt)) return 'review'
  return 'model'
}

function addTotals(target: CategoryUsageTotals, delta: CategoryUsageTotals) {
  target.receipts += delta.receipts
  target.unpricedReceipts += delta.unpricedReceipts
  target.costMicroUsd += delta.costMicroUsd
  target.chargedMicroUsd += delta.chargedMicroUsd
  target.coveredMicroUsd += delta.coveredMicroUsd
  target.fundingUnknownMicroUsd += delta.fundingUnknownMicroUsd
  target.inputTokens += delta.inputTokens
  target.outputTokens += delta.outputTokens
  target.activeSeconds += delta.activeSeconds
}

/**
 * Aggregates classified usage bucket rows into strictly separated `model`, `machine`,
 * and `review` totals while preserving the canonical funding invariant
 * (`cost = charged + covered + fundingUnknown` for Mikka credits receipts;
 * failed holds excluded; tokens kept off `machine`, active compute seconds on `machine`).
 */
export function aggregateUsageCategoryBuckets(
  rows: readonly { category: BillingUsageCategory; row: UsageCategoryBucketRow }[],
): CategorizedUsageSummary {
  const byCategory: Record<BillingUsageCategory, CategoryUsageTotals> = {
    model: emptyTotals(),
    machine: emptyTotals(),
    review: emptyTotals(),
  }

  for (const { category, row } of rows) {
    if (row.state === 'failed') continue
    const bucket = byCategory[category]
    const receipts = nonNegativeInt(row.receipts)
    const unpriced = Math.min(receipts, nonNegativeInt(row.unpricedReceipts))
    bucket.receipts += receipts
    bucket.unpricedReceipts += unpriced

    const settled = (row.state ?? 'settled') === 'settled'
    if (settled) {
      const cost = nonNegativeInt(row.costMicroUsd)
      bucket.costMicroUsd += cost
      if (isCreditsSource(row.billingSource)) {
        const covered = Math.min(cost, nonNegativeInt(row.coveredMicroUsd))
        const fundingUnknown = Math.min(cost - covered, nonNegativeInt(row.fundingUnknownMicroUsd))
        const charged = Math.max(0, cost - covered - fundingUnknown)
        bucket.coveredMicroUsd += covered
        bucket.fundingUnknownMicroUsd += fundingUnknown
        bucket.chargedMicroUsd += charged
      }
    }

    if (category === 'machine') {
      bucket.activeSeconds += nonNegativeFloat(row.activeSeconds)
    } else {
      bucket.inputTokens += nonNegativeInt(row.inputTokens)
      bucket.outputTokens += nonNegativeInt(row.outputTokens)
    }
  }

  const totals = emptyTotals()
  for (const category of BILLING_USAGE_CATEGORIES) {
    addTotals(totals, byCategory[category])
  }
  return { byCategory, totals }
}
