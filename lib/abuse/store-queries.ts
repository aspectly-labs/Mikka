import type { PoolClient } from 'pg'
import { queryMonthlyOverageMicroUsd } from '../billing/overage-window'
import { resourceBudgetAdmission } from '../billing/resource-budgets'
import { jsonbSafeBigIntExprSql } from '../primitives/jsonb-predicates'
import { MICRO_USD_PER_POINT } from '../billing/points'

export type Query = Pick<PoolClient, 'query'>

export type HostedBalance = { verified: boolean; free: number; plan: number; purchased: number }

export const expiredMachineHold = `state='unknown' AND COALESCE("machineCompute"->>'source'='cloudflare_cgroup_list',false)
  AND "createdAt" < now() - interval '24 hours'`
const abandonedHold = `"settledAt" IS NULL AND "metronomeDueAt" IS NULL AND (("createdAt" < now() - interval '10 minutes'
  AND (state='pending' OR (state='unknown' AND "generationId" IS NULL))) OR (${expiredMachineHold}))`
export const releaseMachineHold = `"machineCompute"="machineCompute"||'{"outcome":"measurement_expired"}'::jsonb,
  "machineComputeReviewAt"=NULL`

function grantAllocationEntriesSql(column: 'planAllocations' | 'purchasedAllocations') {
  const value = `u."${column}"`
  // The old keyed lookup ignored non-objects. The per-row debt calculation below keeps its own rules.
  return `jsonb_each_text(CASE WHEN jsonb_typeof(${value})='object' THEN ${value} ELSE '{}'::jsonb END)`
}

export function reduceBucketAllocations(
  allocations: Record<string, number>,
  newBucketTotal: number,
  orderedGrantIds: string[],
) {
  let allocatedTotal = 0
  for (const amount of Object.values(allocations)) allocatedTotal += Number(amount)
  let toRemove = Math.max(0, allocatedTotal - newBucketTotal)
  if (toRemove <= 0) return
  const order = [...orderedGrantIds]
  const seen = new Set(order)
  for (const grantId of Object.keys(allocations).reverse()) {
    if (!seen.has(grantId)) order.push(grantId)
  }
  for (const grantId of order) {
    const current = Number(allocations[grantId] ?? 0)
    if (current <= 0) continue
    const cut = Math.min(current, toRemove)
    const next = current - cut
    if (next > 0) allocations[grantId] = next
    else delete allocations[grantId]
    toRemove -= cut
    if (toRemove === 0) break
  }
}

export async function lockWorkspaces(tx: Query, ...workspaceIds: string[]) {
  for (const workspaceId of [...new Set(workspaceIds)].sort((a, b) => a.localeCompare(b, 'en'))) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`hosted:${workspaceId}`])
  }
}

export async function lockFreeBudget(tx: Query) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('hosted-free-budget',0))")
}

export async function queryDailyUnpaidMicroUsd(tx: Query): Promise<number> {
  return Number(
    (
      await tx.query(
        `SELECT COALESCE(sum("unpaidMicroUsd"+CASE WHEN state IN ('pending','unknown') THEN "reservedUnpaid" ELSE 0 END),0) AS n FROM hosted_usage WHERE "createdAt">now()-interval '24 hours'`,
      )
    ).rows[0].n,
  )
}

/**
 * Fail reservations that can no longer settle, so a stuck row never keeps its
 * hold and concurrency slot forever. A real call settles within
 * HOSTED_CALL_TIMEOUT_MS (60s); the 10-minute margin is far wider so a live
 * stream is never cut. A pending row past it crashed before settling; an
 * unknown row with no generationId can never be reconciled (the cost lookup
 * needs the id). Any reserved free allowance is refunded; no money was charged.
 * The caller already holds the workspace lock.
 */
export async function releaseAbandonedHolds(tx: Query, workspaceId: string) {
  const reaped = await tx.query<{ reservedFree: string }>(
    `UPDATE hosted_usage SET state='failed',"settledAt"=now(),
      "machineCompute"=CASE WHEN ${expiredMachineHold} THEN "machineCompute"||'{"outcome":"measurement_expired"}'::jsonb ELSE "machineCompute" END,
      "machineComputeReviewAt"=CASE WHEN ${expiredMachineHold} THEN NULL ELSE "machineComputeReviewAt" END
     WHERE "workspaceId"=$1 AND (${abandonedHold})
     RETURNING "reservedFree"`,
    [workspaceId],
  )
  const refund = reaped.rows.reduce((sum, row) => sum + Number(row.reservedFree), 0)
  if (refund > 0) {
    await tx.query(
      'UPDATE hosted_allowances SET remaining=remaining+$2 WHERE "workspaceId"=$1',
      [workspaceId, refund],
    )
  }
}

export async function queryWorkspaceBalance(tx: Query, workspaceId: string, at = new Date()): Promise<HostedBalance> {
  // Already-incurred debt offsets unused free credit as well. Clamping each
  // bucket independently must not turn an overdraft into new spending power.
  const {
    rows: [row],
  } = await tx.query(
    `WITH usage AS MATERIALIZED (
      SELECT "planAllocations","purchasedAllocations","purchasedMicroUsd","reservedPurchased",state
      FROM hosted_usage WHERE "workspaceId"=$1
    ), grants AS MATERIALIZED (
      SELECT g.id,g.bucket,g."expiresAt",
        (g.points::bigint+COALESCE((SELECT sum(r.points) FROM workspace_credit_grants r WHERE r."parentGrantId"=g.id),0))*$2::bigint AS credit
      FROM workspace_credit_grants g
      WHERE g."workspaceId"=$1 AND g."parentGrantId" IS NULL AND g.points>0
        AND (g.bucket='purchased' OR (g.bucket='plan' AND (g."periodStart" IS NULL OR g."periodStart"<=$3) AND (g."expiresAt" IS NULL OR g."expiresAt">$3)))
    ), allocated AS MATERIALIZED (
      SELECT g.id,sum(${jsonbSafeBigIntExprSql('a.value')}) AS spent
      FROM usage u
      CROSS JOIN LATERAL (
        SELECT 'plan' AS bucket,key,value FROM ${grantAllocationEntriesSql('planAllocations')}
        UNION ALL
        SELECT 'purchased' AS bucket,key,value FROM ${grantAllocationEntriesSql('purchasedAllocations')}
      ) a
      JOIN grants g ON g.bucket=a.bucket AND g.id::text=a.key COLLATE "C"
      GROUP BY g.id
    ), balances AS MATERIALIZED (SELECT
    (EXISTS(SELECT 1 FROM hosted_verifications WHERE "workspaceId"=$1) OR EXISTS(SELECT 1 FROM workspace_credit_grants WHERE "workspaceId"=$1 AND points>0 AND ((bucket='purchased' AND ("expiresAt" IS NULL OR "expiresAt">$3)) OR (bucket='plan' AND ("periodStart" IS NULL OR "periodStart"<=$3) AND ("expiresAt" IS NULL OR "expiresAt">$3))))) AS verified,
    COALESCE((SELECT remaining FROM hosted_allowances WHERE "workspaceId"=$1),0) AS free,
    COALESCE((SELECT sum(GREATEST(0,g.credit-COALESCE(a.spent,0)))
      FROM grants g LEFT JOIN allocated a USING (id) WHERE g.bucket='plan'),0) AS plan,
    COALESCE((SELECT sum(GREATEST(0,g.credit-COALESCE(a.spent,0)))
      FROM grants g LEFT JOIN allocated a USING (id) WHERE g.bucket='purchased' AND (g."expiresAt" IS NULL OR g."expiresAt">$3)),0)
    -COALESCE((SELECT sum(GREATEST(0,COALESCE(a.spent,0)-g.credit))
      FROM grants g LEFT JOIN allocated a USING (id) WHERE g.bucket='purchased'),0)
    -COALESCE((SELECT sum(GREATEST(0,u."purchasedMicroUsd"-COALESCE((SELECT sum(${jsonbSafeBigIntExprSql('v.value')}) FROM jsonb_each_text(COALESCE(u."purchasedAllocations",'{}'::jsonb)) v),0))+CASE WHEN u.state IN ('pending','unknown') THEN u."reservedPurchased" ELSE 0 END) FROM usage u),0)
    -COALESCE((SELECT sum(-points::bigint)*$2::bigint FROM workspace_credit_grants WHERE "workspaceId"=$1 AND bucket='purchased' AND "parentGrantId" IS NULL AND points<0),0) AS purchased)
    SELECT verified,GREATEST(0,free+LEAST(0,purchased+plan))::float8 AS free,
      GREATEST(0,plan+LEAST(0,purchased))::float8 AS plan,GREATEST(0,purchased)::float8 AS purchased FROM balances`,
    [workspaceId, MICRO_USD_PER_POINT, at],
  )
  return row as HostedBalance
}

/** Actual receipts plus in-flight holds, serialized by the existing hosted admission lock. */
export async function queryWorkspaceBudget(
  tx: Query,
  workspaceId: string,
  sourceWorkspaceId: string,
  attribution: Parameters<typeof resourceBudgetAdmission>[2],
  estimate: number,
  requireCompleteAttribution = true,
) {
  const { rows } = await tx.query<{ workspaceId: string; limit: number; spent: number }>(`SELECT s."workspaceId",s."monthlyCreditLimit"*$3::float8 AS "limit",
    COALESCE((SELECT sum(CASE WHEN u.state IN ('pending','unknown') THEN COALESCE(u."costMicroUsd",u."holdMicroUsd") ELSE COALESCE(u."costMicroUsd",0) END)
      FROM hosted_usage u WHERE (CASE WHEN s."workspaceId"=$1 THEN u."workspaceId"=s."workspaceId" ELSE COALESCE(u."usageWorkspaceId",u."workspaceId")=s."workspaceId" END)
        AND u.state<>'failed' AND COALESCE(u."billingSource",'credits')='credits'
        AND u."createdAt">=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::float8 AS spent
    FROM workspace_settings s WHERE s."workspaceId"=ANY($2::uuid[]) AND s."monthlyCreditLimit" IS NOT NULL`,
  [workspaceId, [...new Set([workspaceId, sourceWorkspaceId])], MICRO_USD_PER_POINT])
  return rows.every(row => row.limit - row.spent > 0 && row.limit - row.spent >= estimate)
    && resourceBudgetAdmission(tx, workspaceId, attribution, estimate, requireCompleteAttribution)
}

export async function queryActivePaidOveragePolicy(tx: Query, workspaceId: string): Promise<{
  overageEnabled: boolean
  overageMonthlyCapPoints: number | null
} | null> {
  const { rows: [meta] } = await tx.query<{ available: boolean }>(`SELECT to_regclass('workspace_billing') IS NOT NULL AS available`)
  if (!meta?.available) return null
  const billing = (await tx.query<{
    billingModel: string
    billingExpiresAt: Date | null
    overageEnabled: boolean
    overageMonthlyCapPoints: number | null
  }>(
    `SELECT "billingModel","billingExpiresAt","overageEnabled","overageMonthlyCapPoints"
     FROM workspace_billing WHERE "workspaceId"=$1`,
    [workspaceId],
  )).rows[0]
  if (
    !billing
    || billing.billingModel !== 'resource_v1'
    || !billing.billingExpiresAt
    || billing.billingExpiresAt.getTime() <= Date.now()
  ) return null
  return {
    overageEnabled: billing.overageEnabled,
    overageMonthlyCapPoints: billing.overageMonthlyCapPoints,
  }
}

export async function checkOverageRefusal(
  tx: Query,
  workspaceId: string,
  balance: { free: number; plan: number; purchased: number },
  flightHeld: number,
  estimate: number,
  isPrepaid = false,
): Promise<'usage_budget_exhausted' | 'points_exhausted' | null> {
  const billing = await queryActivePaidOveragePolicy(tx, workspaceId)
  if (!billing) return null
  const planBudget = isPrepaid ? balance.plan : balance.free + balance.plan
  const planHeadroom = planBudget - flightHeld
  const spillsPastPlan = planBudget <= 0 || ((isPrepaid || flightHeld > 0) && planHeadroom < estimate)
  if (!spillsPastPlan) return null
  if (!billing.overageEnabled) {
    return balance.purchased > 0 ? 'usage_budget_exhausted' : 'points_exhausted'
  }
  if (billing.overageMonthlyCapPoints !== null) {
    const capMicroUsd = billing.overageMonthlyCapPoints * MICRO_USD_PER_POINT
    const spent = await queryMonthlyOverageMicroUsd(tx, workspaceId, { includeReservedPurchased: true })
    const inFlightOverage = Math.max(0, flightHeld - Math.max(0, planBudget))
    const neededOverage = Math.max(0, estimate - Math.max(0, planHeadroom))
    if (capMicroUsd - spent - inFlightOverage <= 0 || capMicroUsd - spent - inFlightOverage < neededOverage) {
      return 'usage_budget_exhausted'
    }
  }
  return null
}

/** Holds and slots of this workspace's calls that have not settled. */
export async function queryWorkspaceInFlight(tx: Query, workspaceId: string) {
  const {
    rows: [row],
  } = await tx.query(
    `SELECT COALESCE(sum("holdMicroUsd"),0)::float8 AS held, count(*) FILTER (WHERE state='pending')::int AS calls
     FROM hosted_usage WHERE "workspaceId"=$1 AND state IN ('pending','unknown') AND NOT (${abandonedHold})`,
    [workspaceId],
  )
  return row as { held: number; calls: number }
}

export async function allocateBucketGrants(
  tx: Query,
  workspaceId: string,
  bucket: 'plan' | 'purchased',
  amountMicroUsd: number,
  createdAt: Date,
): Promise<{ allocated: number; allocations: Record<string, number> }> {
  const allocations: Record<string, number> = {}
  if (amountMicroUsd <= 0) return { allocated: 0, allocations }
  const col = bucket === 'plan' ? 'planAllocations' : 'purchasedAllocations'
  const periodFilter = bucket === 'plan' ? `AND (g."periodStart" IS NULL OR g."periodStart"<=$3)` : ''
  const grants = await tx.query<{ id: string; remaining: number }>(
    `WITH grants AS MATERIALIZED (
      SELECT g.id,g.points,g."expiresAt"
      FROM workspace_credit_grants g WHERE g."workspaceId"=$1 AND g.bucket='${bucket}' AND g."parentGrantId" IS NULL AND g.points>0 ${periodFilter} AND (g."expiresAt" IS NULL OR g."expiresAt">$3)
    ), allocated AS (
      SELECT g.id,sum(${jsonbSafeBigIntExprSql('v.value')}) AS spent
      FROM hosted_usage u CROSS JOIN LATERAL ${grantAllocationEntriesSql(col)} v
      JOIN grants g ON g.id::text=v.key COLLATE "C"
      WHERE u."workspaceId"=$1
      GROUP BY g.id
    )
    SELECT g.id,GREATEST(0,(g.points::bigint+COALESCE((SELECT sum(r.points) FROM workspace_credit_grants r WHERE r."parentGrantId"=g.id),0))*$2::bigint-COALESCE(a.spent,0))::float8 AS remaining
    FROM grants g LEFT JOIN allocated a USING (id)
    ORDER BY g."expiresAt" ASC NULLS LAST,g.id`,
    [workspaceId, MICRO_USD_PER_POINT, createdAt],
  )
  let remaining = amountMicroUsd
  for (const grant of grants.rows) {
    const amount = Math.min(remaining, grant.remaining)
    if (amount > 0) allocations[grant.id] = amount
    remaining -= amount
    if (remaining === 0) break
  }
  return { allocated: amountMicroUsd - remaining, allocations }
}
