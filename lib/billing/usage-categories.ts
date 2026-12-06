import { parseMachineLedgerLabel } from '@/lib/cloud-computer/machine-pricing'
import type { EmitMeterEventInput } from './stripe-meters'

/**
 * Canonical 3-category billing & usage contract (#4074 Slice 2, #2506):
 * separates model token calls, cloud machine compute, and independent review services
 * across domain classification, read aggregation, and Stripe Billing Meter export.
 */
export const BILLING_USAGE_CATEGORIES = ['model', 'machine', 'review'] as const
export type BillingUsageCategory = (typeof BILLING_USAGE_CATEGORIES)[number]

/** Distinct Stripe Billing Meter event names per usage category (#4060, #4074). */
export const STRIPE_METER_EVENT_NAMES: Readonly<Record<BillingUsageCategory, string>> = {
  model: 'mikka_model_usage_micro_usd',
  machine: 'mikka_machine_compute_micro_usd',
  review: 'mikka_review_service_micro_usd',
}

export interface UsageReceiptRecord {
  id?: string | null
  model: string
  state?: 'pending' | 'unknown' | 'settled' | 'failed' | string | null
  billingSource?: 'credits' | 'subscription' | 'api_key' | string | null
  costMicroUsd?: number | string | null
  platformMicroUsd?: number | string | null
  inputTokens?: number | string | null
  outputTokens?: number | string | null
  usageTurnRef?: string | null
  reviewService?: boolean | null
  machineCompute?: { provisionedMs?: number; activeSeconds?: number } | null
  settledAt?: Date | null
}

export interface CategoryUsageTotals {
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

function isCreditsSource(source: string | null | undefined): boolean {
  return source !== 'subscription' && source !== 'api_key'
}

function isMachineReceipt(receipt: Pick<UsageReceiptRecord, 'id' | 'model' | 'billingSource'>): boolean {
  if (!isCreditsSource(receipt.billingSource)) return false
  const id = receipt.id ?? ''
  if (!id.startsWith('machine:')) return false
  const identity = parseMachineLedgerLabel(receipt.model)
  if (!identity) return false
  return (identity.provider === 'e2b') === id.startsWith('machine:e2b:')
}

function isReviewReceipt(receipt: Pick<UsageReceiptRecord, 'id' | 'model' | 'usageTurnRef' | 'reviewService'>): boolean {
  if (receipt.reviewService === true) return true
  const id = receipt.id ?? ''
  if (id.startsWith('review:') || id.startsWith('code-review:')) return true
  const turnRef = receipt.usageTurnRef ?? ''
  if (turnRef.startsWith('review:') || turnRef.startsWith('code-review:')) return true
  return receipt.model.startsWith('review/') || receipt.model.startsWith('code-review/')
}

/**
 * Classifies a `hosted_usage` receipt into one of the 3 billing categories:
 * - `machine`: E2B / Cloudflare machine compute chunks (id + SKU label verified, credits source only)
 * - `review`: independent code/PR review service receipts
 * - `model`: model inference / token receipts (default)
 */
export function classifyUsageReceipt(
  receipt: Pick<UsageReceiptRecord, 'id' | 'model' | 'billingSource' | 'usageTurnRef' | 'reviewService'>,
): BillingUsageCategory {
  if (isMachineReceipt(receipt)) return 'machine'
  if (isReviewReceipt(receipt)) return 'review'
  return 'model'
}

function machineSecondsOf(receipt: Pick<UsageReceiptRecord, 'machineCompute'>): number {
  const compute = receipt.machineCompute
  if (!compute) return 0
  if (typeof compute.activeSeconds === 'number' && Number.isFinite(compute.activeSeconds) && compute.activeSeconds > 0) {
    return compute.activeSeconds
  }
  if (typeof compute.provisionedMs === 'number' && Number.isFinite(compute.provisionedMs) && compute.provisionedMs > 0) {
    return compute.provisionedMs / 1000
  }
  return 0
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

function receiptFunding(receipt: UsageReceiptRecord): {
  settledCost: number | null
  charged: number
  covered: number
  fundingUnknown: number
} {
  const settled = (receipt.state ?? 'settled') === 'settled' && receipt.costMicroUsd !== null && receipt.costMicroUsd !== undefined
  if (!settled) return { settledCost: null, charged: 0, covered: 0, fundingUnknown: 0 }
  const cost = nonNegativeInt(receipt.costMicroUsd)
  if (!isCreditsSource(receipt.billingSource)) {
    return { settledCost: cost, charged: 0, covered: 0, fundingUnknown: 0 }
  }
  if (receipt.platformMicroUsd === null || receipt.platformMicroUsd === undefined) {
    return { settledCost: cost, charged: 0, covered: 0, fundingUnknown: cost }
  }
  const covered = Math.min(cost, nonNegativeInt(receipt.platformMicroUsd))
  return { settledCost: cost, charged: cost - covered, covered, fundingUnknown: 0 }
}

/**
 * Aggregates receipts into strictly separated `model`, `machine`, and `review` totals
 * while preserving the canonical funding invariant (`cost = charged + covered + fundingUnknown`
 * for Mikka credits receipts; failed holds excluded; unpriced receipts never read as zero).
 */
export function aggregateUsageByCategory(receipts: readonly UsageReceiptRecord[]): CategorizedUsageSummary {
  const byCategory: Record<BillingUsageCategory, CategoryUsageTotals> = {
    model: emptyTotals(),
    machine: emptyTotals(),
    review: emptyTotals(),
  }

  for (const receipt of receipts) {
    if (receipt.state === 'failed') continue
    const category = classifyUsageReceipt(receipt)
    const bucket = byCategory[category]
    bucket.receipts += 1

    const { settledCost, charged, covered, fundingUnknown } = receiptFunding(receipt)
    if (settledCost === null) {
      bucket.unpricedReceipts += 1
    } else {
      bucket.costMicroUsd += settledCost
      bucket.chargedMicroUsd += charged
      bucket.coveredMicroUsd += covered
      bucket.fundingUnknownMicroUsd += fundingUnknown
    }

    if (category === 'machine') {
      bucket.activeSeconds += machineSecondsOf(receipt)
    } else {
      bucket.inputTokens += nonNegativeInt(receipt.inputTokens)
      bucket.outputTokens += nonNegativeInt(receipt.outputTokens)
    }
  }

  const totals = emptyTotals()
  for (const category of BILLING_USAGE_CATEGORIES) {
    addTotals(totals, byCategory[category])
  }
  return { byCategory, totals }
}

/**
 * Projects a settled, authorized Mikka-credits receipt into a category-scoped Stripe Billing
 * Meter Event input (`model` / `machine` / `review`). Returns `null` for non-chargeable,
 * failed, unpriced, external (BYOK/subscription), platform-covered, or unknown-funding rows.
 */
export function toStripeMeterEventInput(
  receipt: UsageReceiptRecord,
  customerId: string,
): EmitMeterEventInput | null {
  if (!receipt.id || receipt.state === 'failed' || !isCreditsSource(receipt.billingSource)) return null
  const { settledCost, charged } = receiptFunding(receipt)
  if (settledCost === null || charged <= 0) return null
  const category = classifyUsageReceipt(receipt)
  return {
    usageId: receipt.id,
    customerId,
    eventName: STRIPE_METER_EVENT_NAMES[category],
    value: charged,
    ...(receipt.settledAt ? { occurredAt: receipt.settledAt } : {}),
  }
}
