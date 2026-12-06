/**
 * Pure Credit Grants lifecycle, priority-ordered FIFO allocation, and LIFO refund reversal
 * contract (#4074, #4060, #2506).
 *
 * Invariants:
 * 1. Voided, expired, and not-yet-effective (`scheduled`) grants are never spendable.
 * 2. Consumption follows explicit priority (or default bucket rank: promotional → plan → purchased),
 *    then FIFO by earliest `expiresAt` (`NULLS LAST`), then deterministic grant ID.
 * 3. Exact micro-USD conservation holds for both allocation (`allocated + unallocated === requested`)
 *    and LIFO refund reversal (`refunded + remaining === originalAllocated`).
 */

export const CREDIT_GRANT_BUCKETS = ['promotional', 'plan', 'purchased'] as const
export type CreditGrantBucket = (typeof CREDIT_GRANT_BUCKETS)[number]

export type CreditGrantLifecycleStatus = 'active' | 'scheduled' | 'expired' | 'voided' | 'exhausted'

export const DEFAULT_BUCKET_PRIORITY: Readonly<Record<CreditGrantBucket, number>> = {
  promotional: 10,
  plan: 20,
  purchased: 30,
}

export interface CreditGrantRecord {
  id: string
  bucket: CreditGrantBucket
  /** Original positive credit amount in micro-USD. */
  amountMicroUsd: number
  /** Sum of already-allocated spend against this grant in micro-USD. */
  spentMicroUsd: number
  /** Linked refund adjustments in micro-USD (negative or zero). */
  refundAdjustmentMicroUsd?: number
  /** Optional explicit consumption priority (lower number consumed first). */
  priority?: number | null
  effectiveAt?: Date | null
  expiresAt?: Date | null
  voidedAt?: Date | null
}

export interface CreditGrantAllocation {
  grantId: string
  bucket: CreditGrantBucket
  amountMicroUsd: number
}

export interface CreditGrantAllocationResult {
  requestedMicroUsd: number
  allocatedMicroUsd: number
  unallocatedMicroUsd: number
  allocations: CreditGrantAllocation[]
}

export interface CreditGrantRefundResult {
  requestedRefundMicroUsd: number
  refundedMicroUsd: number
  remainingAllocations: CreditGrantAllocation[]
}

export interface CreditGrantBalanceSummary {
  promotionalMicroUsd: number
  planMicroUsd: number
  purchasedMicroUsd: number
  totalSpendableMicroUsd: number
  expiredMicroUsd: number
  voidedMicroUsd: number
  scheduledMicroUsd: number
  deficitClawbackMicroUsd: number
}

function assertNonNegativeSafeInt(value: number, code: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(code)
  }
}

function netCreditMicroUsd(grant: CreditGrantRecord): number {
  const refund = grant.refundAdjustmentMicroUsd ?? 0
  return grant.amountMicroUsd + refund
}

function effectivePriority(grant: CreditGrantRecord): number {
  if (typeof grant.priority === 'number' && Number.isFinite(grant.priority)) {
    return grant.priority
  }
  return DEFAULT_BUCKET_PRIORITY[grant.bucket]
}

/** Computes the current lifecycle status and spendable micro-USD remaining on one grant at `at`. */
export function evaluateCreditGrantStatus(
  grant: CreditGrantRecord,
  at: Date = new Date(),
): { status: CreditGrantLifecycleStatus; spendableMicroUsd: number; deficitMicroUsd: number } {
  const net = netCreditMicroUsd(grant)
  const rawRemaining = net - grant.spentMicroUsd
  const deficitMicroUsd = rawRemaining < 0 ? -rawRemaining : 0
  if (grant.voidedAt) {
    return { status: 'voided', spendableMicroUsd: 0, deficitMicroUsd }
  }
  const nowMs = at.getTime()
  if (grant.effectiveAt && grant.effectiveAt.getTime() > nowMs) {
    return { status: 'scheduled', spendableMicroUsd: 0, deficitMicroUsd }
  }
  if (grant.expiresAt && grant.expiresAt.getTime() <= nowMs) {
    return { status: 'expired', spendableMicroUsd: 0, deficitMicroUsd }
  }
  if (rawRemaining <= 0) {
    return { status: 'exhausted', spendableMicroUsd: 0, deficitMicroUsd }
  }
  return { status: 'active', spendableMicroUsd: rawRemaining, deficitMicroUsd: 0 }
}

function compareGrantsForFifo(a: CreditGrantRecord, b: CreditGrantRecord): number {
  const prioDiff = effectivePriority(a) - effectivePriority(b)
  if (prioDiff !== 0) return prioDiff
  const aExp = a.expiresAt ? a.expiresAt.getTime() : Number.POSITIVE_INFINITY
  const bExp = b.expiresAt ? b.expiresAt.getTime() : Number.POSITIVE_INFINITY
  if (aExp !== bExp) return aExp - bExp
  return a.id.localeCompare(b.id, 'en')
}

function compareGrantsForLifo(a: CreditGrantRecord | undefined, b: CreditGrantRecord | undefined, aId: string, bId: string): number {
  const aExp = a?.expiresAt ? a.expiresAt.getTime() : Number.POSITIVE_INFINITY
  const bExp = b?.expiresAt ? b.expiresAt.getTime() : Number.POSITIVE_INFINITY
  if (aExp !== bExp) return bExp - aExp
  return bId.localeCompare(aId, 'en')
}

/**
 * Allocates `amountMicroUsd` across active grants in priority → FIFO expiry → ID order.
 * Never consumes voided, scheduled, or expired grants.
 */
export function allocateCreditGrants(
  grants: readonly CreditGrantRecord[],
  amountMicroUsd: number,
  at: Date = new Date(),
  options: { allowedBuckets?: readonly CreditGrantBucket[] } = {},
): CreditGrantAllocationResult {
  assertNonNegativeSafeInt(amountMicroUsd, 'invalid_allocation_amount')
  if (amountMicroUsd === 0) {
    return { requestedMicroUsd: 0, allocatedMicroUsd: 0, unallocatedMicroUsd: 0, allocations: [] }
  }
  const allowed = options.allowedBuckets ? new Set(options.allowedBuckets) : null
  const ordered = [...grants]
    .filter(grant => !allowed || allowed.has(grant.bucket))
    .sort(compareGrantsForFifo)

  let remaining = amountMicroUsd
  const allocations: CreditGrantAllocation[] = []
  for (const grant of ordered) {
    if (remaining === 0) break
    const { status, spendableMicroUsd } = evaluateCreditGrantStatus(grant, at)
    if (status !== 'active' || spendableMicroUsd <= 0) continue
    const take = Math.min(remaining, spendableMicroUsd)
    allocations.push({ grantId: grant.id, bucket: grant.bucket, amountMicroUsd: take })
    remaining -= take
  }

  return {
    requestedMicroUsd: amountMicroUsd,
    allocatedMicroUsd: amountMicroUsd - remaining,
    unallocatedMicroUsd: remaining,
    allocations,
  }
}

/**
 * Reverses `refundMicroUsd` across existing grant allocations in LIFO expiry order
 * (`expiresAt DESC NULLS FIRST`, then `grantId DESC`) so longer-lived / non-expiring grants recover first.
 */
export function refundCreditGrantAllocations(
  grants: readonly CreditGrantRecord[],
  allocations: readonly CreditGrantAllocation[],
  refundMicroUsd: number,
): CreditGrantRefundResult {
  assertNonNegativeSafeInt(refundMicroUsd, 'invalid_refund_amount')
  const grantById = new Map(grants.map(grant => [grant.id, grant]))
  const working = allocations
    .filter(item => item.amountMicroUsd > 0)
    .map(item => ({ ...item }))

  const order = [...working].sort((a, b) =>
    compareGrantsForLifo(grantById.get(a.grantId), grantById.get(b.grantId), a.grantId, b.grantId),
  )

  let toRefund = refundMicroUsd
  const cutByGrantId = new Map<string, number>()
  for (const item of order) {
    if (toRefund === 0) break
    const cut = Math.min(item.amountMicroUsd, toRefund)
    cutByGrantId.set(item.grantId, (cutByGrantId.get(item.grantId) ?? 0) + cut)
    toRefund -= cut
  }

  const remainingAllocations: CreditGrantAllocation[] = []
  for (const item of working) {
    const cut = cutByGrantId.get(item.grantId) ?? 0
    const next = item.amountMicroUsd - cut
    if (next > 0) {
      remainingAllocations.push({ ...item, amountMicroUsd: next })
    }
  }

  return {
    requestedRefundMicroUsd: refundMicroUsd,
    refundedMicroUsd: refundMicroUsd - toRefund,
    remainingAllocations,
  }
}

/**
 * Summarizes spendable, expired, voided, scheduled, and linked-refund clawback balances at `at`.
 * Linked-refund deficits on purchased grants reduce spendable purchased balance (and cascade to
 * plan/promotional if larger, matching `HostedUsageStore.balance` debt-offset semantics).
 */
export function summarizeCreditGrantBalances(
  grants: readonly CreditGrantRecord[],
  at: Date = new Date(),
): CreditGrantBalanceSummary {
  let promotional = 0
  let plan = 0
  let purchased = 0
  let expired = 0
  let voided = 0
  let scheduled = 0
  let deficitClawback = 0

  for (const grant of grants) {
    const evaluation = evaluateCreditGrantStatus(grant, at)
    const rawRemaining = Math.max(0, netCreditMicroUsd(grant) - grant.spentMicroUsd)
    if (grant.bucket === 'purchased') {
      deficitClawback += evaluation.deficitMicroUsd
    }
    switch (evaluation.status) {
      case 'active':
        if (grant.bucket === 'promotional') promotional += evaluation.spendableMicroUsd
        else if (grant.bucket === 'plan') plan += evaluation.spendableMicroUsd
        else purchased += evaluation.spendableMicroUsd
        break
      case 'expired':
        expired += rawRemaining
        break
      case 'voided':
        voided += rawRemaining
        break
      case 'scheduled':
        scheduled += rawRemaining
        break
      case 'exhausted':
        break
    }
  }

  const netPurchased = purchased - deficitClawback
  const effectivePlan = Math.max(0, plan + Math.min(0, netPurchased))
  const effectivePromotional = Math.max(0, promotional + Math.min(0, netPurchased + plan))
  const effectivePurchased = Math.max(0, netPurchased)

  return {
    promotionalMicroUsd: effectivePromotional,
    planMicroUsd: effectivePlan,
    purchasedMicroUsd: effectivePurchased,
    totalSpendableMicroUsd: effectivePromotional + effectivePlan + effectivePurchased,
    expiredMicroUsd: expired,
    voidedMicroUsd: voided,
    scheduledMicroUsd: scheduled,
    deficitClawbackMicroUsd: deficitClawback,
  }
}
