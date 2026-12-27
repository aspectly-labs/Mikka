import { queryMonthlyOverageMicroUsd } from '../billing/overage-window'
import { armDueTimerAfterCommit } from '../due-timer'
import { abuseLimits, PaidResourceError } from './policy'
import { MICRO_USD_PER_POINT } from '../billing/points'
import {
  allocateBucketGrants,
  lockFreeBudget,
  lockWorkspaces,
  queryActivePaidOveragePolicy,
  queryDailyUnpaidMicroUsd,
  queryWorkspaceBalance,
  reduceBucketAllocations,
  type HostedBalance,
  type Query,
} from './store-queries'

type LockedUsageRow = {
  workspaceId: string
  state: string
  generationId: string | null
  createdAt: Date
  reservedFree: string | number
  reservedPurchased: string | number
  reservedUnpaid: string | number
  metronomeCustomerId: string | null
  metronomeDimensions: { service_tier?: string } | null
  metronomeDueAt: Date | null
  costMicroUsd?: string | number | null
  unpaidMicroUsd?: string | number | null
  freeMicroUsd?: string | number | null
  planMicroUsd?: string | number | null
  purchasedMicroUsd?: string | number | null
  platformMicroUsd?: string | number | null
  planAllocations?: Record<string, number> | null
  purchasedAllocations?: Record<string, number> | null
}

async function computePaidSettlementBuckets(
  tx: Query,
  row: LockedUsageRow,
  cost: number,
  available: HostedBalance,
  legacyRow: boolean,
  prepaid: boolean,
) {
  // Old rows may already have debited free credit or frozen purchased points.
  // Settle those exact rows without charging their prepaid money twice.
  const reservedFree = Number(row.reservedFree)
  const reservedPurchased = Number(row.reservedPurchased)
  const needsFreeBudget = !prepaid && (
    reservedFree > 0
    || available.free > 0
    || cost > available.plan + available.purchased + reservedPurchased
  )
  let useFree = false
  if (needsFreeBudget) {
    await lockFreeBudget(tx)
    if (legacyRow) {
      useFree = reservedFree > 0
    } else {
      const spent = await queryDailyUnpaidMicroUsd(tx)
      useFree = spent < abuseLimits().dailyMicroUsd
    }
  }
  const free = useFree ? Math.min(cost, reservedFree + available.free) : 0
  const remainingPlan = Math.min(cost - free, available.plan)
  const { allocated: plan, allocations } = await allocateBucketGrants(tx, row.workspaceId, 'plan', remainingPlan, row.createdAt)
  if (plan !== remainingPlan) throw new Error('billing_plan_allocation_changed')
  const excess = cost - free - plan
  const overagePolicy = excess > 0 ? await queryActivePaidOveragePolicy(tx, row.workspaceId) : null
  let maxOverage = excess
  if (overagePolicy) {
    if (!overagePolicy.overageEnabled) {
      maxOverage = 0
    } else if (overagePolicy.overageMonthlyCapPoints !== null) {
      const capMicroUsd = overagePolicy.overageMonthlyCapPoints * MICRO_USD_PER_POINT
      const confirmedSpent = await queryMonthlyOverageMicroUsd(tx, row.workspaceId)
      maxOverage = Math.max(0, capMicroUsd - confirmedSpent)
    }
  }
  const purchased = Math.min(excess, maxOverage)
  const unauthorizedOverage = excess - purchased
  if (unauthorizedOverage > 0 && !needsFreeBudget) {
    await lockFreeBudget(tx)
  }
  const allocatablePurchased = Math.min(purchased, reservedPurchased + available.purchased)
  const { allocations: purchasedAllocations } = await allocateBucketGrants(tx, row.workspaceId, 'purchased', allocatablePurchased, row.createdAt)
  const unpaid =
    (useFree
      ? free + Math.max(0, purchased - available.purchased - reservedPurchased)
      : 0) + unauthorizedOverage // Authorized overrun stays in purchasedMicroUsd as recoverable debt; unauthorized overage never drains protected purchased credits.
  // "unpaidMicroUsd" counts free credit, authorized debt, and unauthorized overage for the platform's
  // daily exposure cap, so it cannot say who paid. "platformMicroUsd" records the non-collectible
  // platform-funded share (`free + unauthorizedOverage`), while `plan + purchased` (including
  // recoverable authorized overrun debt) is the workspace's authorized charge: cost = charged + platform.
  const platformFunded = free + unauthorizedOverage
  return { reservedFree, free, plan, allocations, purchased, purchasedAllocations, unpaid, platformFunded }
}

export async function settleLockedUsage(
  tx: Query,
  id: string,
  cost: number | null,
  inputTokens: number,
  outputTokens: number,
  generationId?: string,
  cache?: { read: number | null; write: number | null } | null,
  messageId?: string | null,
  source: 'receipt' | 'prepaid' | 'metronome' = 'receipt',
) {
  const prepaid = source === 'prepaid'
  const probe = (
    await tx.query<{ workspaceId: string; state: string }>(
      'SELECT "workspaceId", state FROM hosted_usage WHERE id=$1',
      [id],
    )
  ).rows[0]
  if (!probe || probe.state === 'settled' || probe.state === 'failed') return
  await lockWorkspaces(tx, probe.workspaceId)
  const row = (
    await tx.query<LockedUsageRow>('SELECT * FROM hosted_usage WHERE id=$1 FOR UPDATE', [id])
  ).rows[0]
  if (!row || row.state === 'settled' || row.state === 'failed') return
  if (generationId && row.generationId && generationId !== row.generationId)
    throw new Error('usage_generation_mismatch')
  if (messageId) {
    await tx.query('UPDATE hosted_usage SET "usageMessageId"=COALESCE("usageMessageId",$2) WHERE id=$1', [id, messageId])
  }
  const cacheValue = (value: number | null) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  const cacheColumns = [cacheValue(cache?.read ?? null), cacheValue(cache?.write ?? null)]
  // The provider prices native search as one bundle. An ordinary model
  // receipt needs both token counts and cannot substitute a provider price.
  const tier = row.metronomeDimensions?.service_tier
  if (source === 'receipt' && row.metronomeDueAt) return 'queued' as const
  if (source === 'receipt' && tier === 'native_search' && cost !== null && cost > 0) {
    await tx.query('UPDATE hosted_usage SET "metronomeDueAt"=now() WHERE id=$1', [id])
    armDueTimerAfterCommit(tx, 'billing-entitlements')
  } else if (source === 'receipt' && tier && tier !== 'native_search') {
    if (cost !== 0 || cache) cost = null
    if (cache && inputTokens + outputTokens > 0) {
      await tx.query(
        `UPDATE hosted_usage SET state='unknown',"generationId"=COALESCE($2,"generationId"),
         "inputTokens"=$3,"outputTokens"=$4,"cacheReadTokens"=$5,"cacheWriteTokens"=$6,"metronomeDueAt"=now()
         WHERE id=$1`, [id, generationId ?? null, inputTokens, outputTokens, ...cacheColumns])
      armDueTimerAfterCommit(tx, 'billing-entitlements')
      return 'queued' as const
    }
  }
  // Unknown cost never means free. Retain the receipt record and keep its hold
  // until the receipt is reconciled using this same method.
  if (cost === null) {
    await tx.query(
      `UPDATE hosted_usage SET state='unknown',"generationId"=COALESCE($2,"generationId"),
       "inputTokens"=GREATEST("inputTokens",$3),"outputTokens"=GREATEST("outputTokens",$4),
       "cacheReadTokens"=COALESCE($5,"cacheReadTokens"),"cacheWriteTokens"=COALESCE($6,"cacheWriteTokens") WHERE id=$1`,
      [id, generationId ?? null, inputTokens, outputTokens, ...cacheColumns],
    )
    return 'unknown' as const
  }
  if (!Number.isSafeInteger(cost) || cost < 0)
    throw new Error('invalid_usage_cost')
  // Never invent cache figures. Only finite nonnegative integers reach the
  // ledger; anything else is "not collected" and stays NULL.
  // A call admitted just before the period ended keeps access to that paid
  // period's remaining grant; it never consumes a future period's allowance.
  const available = await queryWorkspaceBalance(tx, row.workspaceId, row.createdAt)
  const legacyRow = Number(row.reservedFree) > 0 || Number(row.reservedPurchased) > 0 || Number(row.reservedUnpaid) > 0
  // Who funded the cost is written once, here, as "platformMicroUsd" (#2934): the part the platform paid.
  // The workspace was charged the rest: plan allowance, purchased credit and any overrun debt it owes.
  // Free credit (a hosted_allowances grant) and a free-message turn are the platform's, never a charge.
  // A free-message turn (no card, nothing bought): the platform pays, as unpaid spend under its daily cap,
  // never as a debt the workspace's allowance would repay once a card is verified.
  if (prepaid && available.plan + available.purchased < cost) throw new PaidResourceError('points_exhausted')
  if (!prepaid && !legacyRow && !available.verified && available.purchased <= 0) {
    await lockFreeBudget(tx)
    await tx.query(
      `UPDATE hosted_usage SET state='settled',"costMicroUsd"=$2,"freeMicroUsd"=0,"purchasedMicroUsd"=0,"inputTokens"=$3,"outputTokens"=$4,"generationId"=COALESCE($5,"generationId"),"unpaidMicroUsd"=$2,"platformMicroUsd"=$2,"cacheReadTokens"=$6,"cacheWriteTokens"=$7,"settledAt"=now() WHERE id=$1`,
      [id, cost, inputTokens, outputTokens, generationId ?? null, ...cacheColumns],
    )
    return
  }
  const { reservedFree, free, plan, allocations, purchased, purchasedAllocations, unpaid, platformFunded } =
    await computePaidSettlementBuckets(tx, row, cost, available, legacyRow, prepaid)
  if (reservedFree > 0 || free > 0) {
    await tx.query(
      'UPDATE hosted_allowances SET remaining=remaining+$2-$3 WHERE "workspaceId"=$1',
      [row.workspaceId, reservedFree, free],
    )
  }
  await tx.query(
    `UPDATE hosted_usage SET state='settled',"costMicroUsd"=$2,"freeMicroUsd"=$3,"purchasedMicroUsd"=$4,"inputTokens"=$5,"outputTokens"=$6,"generationId"=COALESCE($7,"generationId"),"unpaidMicroUsd"=$8,"planMicroUsd"=$9,"planAllocations"=$10,"purchasedAllocations"=$11,"cacheReadTokens"=$12,"cacheWriteTokens"=$13,"platformMicroUsd"=$14,"settledAt"=now() WHERE id=$1`,
    [
      id, cost, free, purchased, inputTokens, outputTokens, generationId ?? null, unpaid, plan,
      JSON.stringify(allocations), JSON.stringify(purchasedAllocations), ...cacheColumns, platformFunded,
    ],
  )
}

export async function adjustSettledMachineCostLocked(
  tx: Query,
  id: string,
  workspaceId: string,
  ownerId: string,
  targetCostMicroUsd: number,
): Promise<{ adjusted: boolean; refundedMicroUsd: number }> {
  const probe = (
    await tx.query<{ workspaceId: string; state: string; costMicroUsd: string | null }>(
      'SELECT "workspaceId", state, "costMicroUsd" FROM hosted_usage WHERE id=$1 AND COALESCE("usageWorkspaceId","workspaceId")=$2 AND "executionOwnerId" IS NOT DISTINCT FROM $3',
      [id, workspaceId, ownerId],
    )
  ).rows[0]
  if (!probe || probe.state !== 'settled' || probe.costMicroUsd === null) {
    return { adjusted: false, refundedMicroUsd: 0 }
  }
  await lockWorkspaces(tx, probe.workspaceId)
  const row = (
    await tx.query<LockedUsageRow>(
      'SELECT * FROM hosted_usage WHERE id=$1 AND COALESCE("usageWorkspaceId","workspaceId")=$2 AND "executionOwnerId" IS NOT DISTINCT FROM $3 FOR UPDATE',
      [id, workspaceId, ownerId],
    )
  ).rows[0]
  if (!row || row.state !== 'settled' || row.costMicroUsd === null) {
    return { adjusted: false, refundedMicroUsd: 0 }
  }
  const oldCost = Number(row.costMicroUsd)
  if (!Number.isFinite(oldCost) || targetCostMicroUsd >= oldCost) {
    return { adjusted: false, refundedMicroUsd: 0 }
  }
  let remainingReduction = oldCost - targetCostMicroUsd
  let unpaid = Number(row.unpaidMicroUsd ?? 0)
  let free = Number(row.freeMicroUsd ?? 0)
  let plan = Number(row.planMicroUsd ?? 0)
  let purchased = Number(row.purchasedMicroUsd ?? 0)
  const planAllocations = { ...(row.planAllocations ?? null) }
  const purchasedAllocations = { ...(row.purchasedAllocations ?? null) }

  const nonFreeUnpaid = Math.max(0, unpaid - free)
  const unpaidReduce = Math.min(remainingReduction, nonFreeUnpaid)
  unpaid -= unpaidReduce
  remainingReduction -= unpaidReduce

  const lifoGrantIds = async (allocations: Record<string, number>) => {
    const ids = Object.keys(allocations)
    if (!ids.length) return []
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM workspace_credit_grants
       WHERE "workspaceId"=$1 AND id = ANY($2::uuid[])
       ORDER BY "expiresAt" DESC NULLS FIRST, id DESC`,
      [row.workspaceId, ids],
    )
    return rows.map(grant => grant.id)
  }

  const purchasedReduce = Math.min(remainingReduction, purchased)
  purchased -= purchasedReduce
  remainingReduction -= purchasedReduce
  if (purchasedReduce > 0) {
    reduceBucketAllocations(purchasedAllocations, purchased, await lifoGrantIds(purchasedAllocations))
  }

  const planReduce = Math.min(remainingReduction, plan)
  plan -= planReduce
  remainingReduction -= planReduce
  if (planReduce > 0) {
    reduceBucketAllocations(planAllocations, plan, await lifoGrantIds(planAllocations))
  }

  const freeReduce = Math.min(remainingReduction, free)
  free -= freeReduce
  unpaid = Math.max(0, unpaid - freeReduce)
  if (freeReduce > 0) {
    await tx.query(
      'UPDATE hosted_allowances SET remaining=remaining+$2 WHERE "workspaceId"=$1',
      [row.workspaceId, freeReduce],
    )
  }

  const oldPlatform = row.platformMicroUsd === null || row.platformMicroUsd === undefined ? null : Number(row.platformMicroUsd)
  const oldUnauthorizedOverage = oldPlatform === null ? 0 : Math.max(0, oldPlatform - Number(row.freeMicroUsd ?? 0))
  const unauthorizedOverageReduce = Math.min(unpaidReduce, oldUnauthorizedOverage)
  const nextPlatform = oldPlatform === null ? null : free + (oldUnauthorizedOverage - unauthorizedOverageReduce)

  const nextState = targetCostMicroUsd === 0 ? 'failed' : 'settled'
  await tx.query(
    `UPDATE hosted_usage SET state=$2,"costMicroUsd"=$3,"freeMicroUsd"=$4,"purchasedMicroUsd"=$5,
      "unpaidMicroUsd"=$6,"planMicroUsd"=$7,"planAllocations"=$8,"purchasedAllocations"=$9,"platformMicroUsd"=$10
     WHERE id=$1`,
    [
      id, nextState, targetCostMicroUsd, free, purchased, unpaid, plan,
      JSON.stringify(planAllocations), JSON.stringify(purchasedAllocations), nextPlatform,
    ],
  )
  return { adjusted: true, refundedMicroUsd: oldCost - targetCostMicroUsd }
}
