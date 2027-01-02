import 'server-only'
import { randomUUID } from 'node:crypto'
import { Sandbox, type SandboxApiOpts, type SandboxInfo } from 'e2b'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { withPoolTransaction } from '../db/pool-transaction'
import { pool } from '@/lib/db'
import { isCloudEdition } from '@/lib/edition'
import { e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { armDueTimerSoon } from '@/lib/due-timer'
import { E2BKeyError } from '@/lib/secrets/flag'
import { e2bPricingForHardware, e2bTemplatePricing, type E2BComputeSpec } from './e2b-template-pricing'
import { PaidResourceError } from '../abuse/policy'
import { fundE2BChunk } from './machine-billing'
import { MACHINE_CHUNK_MS, type E2BMachineSize } from './machine-pricing'
import { isE2bDefinitiveRefusal } from './machine-types'
import { CLEAR_RENEWAL_SQL, e2bBillingUnavailable as unavailable, voidUnallocatedE2BCompute, VOID_HOSTED_USAGE_SET } from './e2b-compute-settlement'
import { safeErrorSummary } from '@/lib/primitives/cleanup'

export {
  canReplaceLegacyBotOperation,
  createPrepaidE2B,
  e2bCanReplaceOperation,
  e2bCreationRecoveryAt,
  e2bInitialAllocationNeedsRecovery,
  e2bSnapshotCompute,
  e2bSnapshotFallbackSafe,
  isLegacyE2BThreadAllocation,
  observeMissingE2BAllocation,
  recordE2BComputeSnapshot,
  releaseInterruptedE2BCreation,
  settleE2BAwakeInterval,
  voidUnallocatedE2BCompute,
} from './e2b-compute-settlement'

export const E2B_RENEW_LEAD_MS = 45_000
export const E2B_TIMEOUT_REQUEST_BUDGET_MS = 5_000
const E2B_TIMEOUT_SAFETY_MS = E2B_TIMEOUT_REQUEST_BUDGET_MS + 1_000
export const E2B_REVIEW_TIMEOUT_MARGIN_MS = E2B_TIMEOUT_SAFETY_MS + 1_000
const validDate = (value?: Date) => (value && Number.isFinite(value.getTime()) ? value : undefined)

/** In Cloud, only versioned durable facts prove that no provider create was
 * sent. Every new creation intent writes creationProof=lease_v1 before
 * provider I/O; the first reservation also atomically binds its operation
 * account. This code path cannot send the external request unless its prepaid
 * lease exists; therefore a proved row with no lease never reached the
 * provider, whether or not that account row already exists.
 * Once a lease exists, createPrepaidE2B increments creationAttempts before
 * the external request, so zero attempts is conclusive for old and new rows.
 * Rows without the proof marker may predate this ordering and remain
 * deliberately ambiguous. */
export async function e2bCreateOperationUnstarted(ownerId: string, workspaceId: string, operationId: string) {
  if (!isCloudEdition()) return false
  const result = await pool.query(`SELECT 1 FROM thread_machines m
    WHERE m."operationId"=$1::uuid AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId" IS NULL
      AND ((m.lifecycle->>'creationProof'='lease_v1'
        AND NOT EXISTS (SELECT 1 FROM e2b_compute_leases l WHERE l."operationId"=m."operationId"))
        OR EXISTS (SELECT 1 FROM e2b_compute_leases l WHERE l."operationId"=m."operationId"
          AND l."ownerId"=m."ownerId" AND l."workspaceId"=m."workspaceId" AND l."sandboxId" IS NULL AND l."creationAttempts"=0))
    LIMIT 1`, [operationId, ownerId, workspaceId])
  return result.rowCount === 1
}

export async function recordE2BComputeSandbox(ownerId: string, operationId: string, sandboxId: string, startedAt?: Date, endAt?: Date,
  query: Pick<Pool, 'query'> = pool) {
  if (!isCloudEdition()) return
  const result = await query.query(`UPDATE e2b_compute_leases SET "sandboxId"=$3,"creationMissingAt"=NULL,
    "activeChunkStartedAt"=CASE WHEN "sandboxId" IS NULL AND "chunkIndex"=0
      THEN COALESCE($4::timestamptz,least("activeChunkStartedAt",now()),now()) ELSE "activeChunkStartedAt" END,
    "providerTimeoutAt"=CASE WHEN "sandboxId" IS NULL AND "chunkIndex"=0
      THEN COALESCE($6::timestamptz,"providerTimeoutAt") ELSE "providerTimeoutAt" END,
    "paidUntil"=CASE WHEN "sandboxId" IS NULL AND "chunkIndex"=0 AND $4::timestamptz<=now()
      THEN greatest("paidUntil",$4::timestamptz+$5::int*interval '1 millisecond') ELSE "paidUntil" END
    WHERE "operationId"=$1
    AND "ownerId"=$2 AND "paidUntil" IS NOT NULL AND ("sandboxId" IS NULL OR "sandboxId"=$3)`, [operationId, ownerId, sandboxId, startedAt ?? null, MACHINE_CHUNK_MS, endAt ?? null])
  if (result.rowCount !== 1) throw unavailable()
}

/** Verify the actual geometry before exposing the SDK handle to any task. */
export async function verifyE2BAllocation(ownerId: string, operationId: string, sandboxId: string,
  options: SandboxApiOpts, observed?: Pick<E2BComputeSpec, 'cpuCount' | 'memoryMB'> & { startedAt?: Date; endAt?: Date }) {
  if (!isCloudEdition()) return
  // An uncertain observation retains the prepayment and operation for reconciliation.
  const specs = observed ?? await Sandbox.getInfo(sandboxId, options)
  const { rows: [expected] } = await pool.query<Pick<E2BComputeSpec, 'cpuCount' | 'memoryMB'>>(
    `SELECT "cpuCount","memoryMB" FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2 AND "paidUntil" IS NOT NULL`,
    [operationId, ownerId])
  if (!expected) throw unavailable()
  if (expected.cpuCount !== specs.cpuCount || expected.memoryMB !== specs.memoryMB) {
    await Sandbox.kill(sandboxId, options)
    await voidUnallocatedE2BCompute(ownerId, operationId)
    throw new E2BKeyError('e2b_template_unavailable', 'E2B allocation did not match its verified hardware')
  }
  await recordE2BComputeSandbox(ownerId, operationId, sandboxId, validDate(specs.startedAt), validDate(specs.endAt))
}

type Lease = { operationId: string; ownerId: string; workspaceId: string; providerScope: string;
  templateId: string; size: E2BMachineSize; hourlyMicroUsd: number; pricingVersion: string; chunkIndex: number }
type Target = { workspaceId: string; runId: string | null }
type FundedKeepAlivePayment = { kind: 'funded'; operationId: string; index: number; activated?: number; dispatchId?: string; baselineDeadline?: Date }
type KeepAlivePaymentState = { kind: 'untracked' } | FundedKeepAlivePayment

async function paidTimeout(lease: Lease, target: Target, requestedMs: number, renew = true, creation = false, beforeRenew?: () => Promise<unknown>): Promise<{ timeoutMs: number; payment: FundedKeepAlivePayment }> {
  let activated: number | undefined
  let refusal: PaidResourceError | undefined
  const claimStatement = renew ? new PgDialect().sqlToQuery(sql`
    UPDATE e2b_compute_leases SET "pendingAt"=coalesce("pendingAt",greatest(now(),"paidUntil")),
        "pendingRunId"=CASE WHEN "pendingAt" IS NULL THEN ${target.runId} ELSE "pendingRunId" END,
        "fundingOpenedAt"=coalesce("fundingOpenedAt",clock_timestamp())
      WHERE "operationId"=${lease.operationId} AND ("paidUntil" IS NULL OR "paidUntil"<=now()+least(${E2B_RENEW_LEAD_MS}::int,${requestedMs}::int)*interval '1 millisecond')
        AND (NOT ${creation}::boolean OR "chunkIndex"=-1) AND "renewalReviewAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${agentRuns} WHERE id=${target.runId} AND "stopRequestedAt" IS NOT NULL)
      RETURNING "chunkIndex","pendingRunId"`) : undefined
  const claim = claimStatement ? (await pool.query<{ chunkIndex: number; pendingRunId: string | null }>(claimStatement.sql, claimStatement.params)).rows[0] : undefined
  if (claim) {
    armDueTimerSoon('run-recovery')
    await beforeRenew?.()
    const index = claim.chunkIndex + 1
    try {
      await fundE2BChunk({ provider: 'e2b', ownerId: lease.ownerId, workspaceId: target.workspaceId, runId: claim.pendingRunId,
        operationId: lease.operationId, index, size: lease.size, hourlyMicroUsd: lease.hourlyMicroUsd })
    } catch (error) {
      if (!(error instanceof PaidResourceError)) throw error
      refusal = error
    }

    // Settlement precedes activation. A lost response reuses this exact chunk;
    // concurrent confirmations advance the paid deadline only once. The provider's
    // last confirmed timeout stays until the provider confirms the new one
    // (useE2BKeepAlivePayment): until then the sandbox can only run to the old one.
    if (!refusal) {
      // Only two active windows are retained. Queue the finished one before it rolls off the lease.
      const activation = await pool.query(`WITH lease AS (
        SELECT * FROM e2b_compute_leases WHERE "operationId"=$1 AND "chunkIndex"=$2-1 FOR UPDATE
      ), completed AS (
        UPDATE hosted_usage u SET "metronomeDueAt"=now(),"machineCompute"=jsonb_build_object('activeSeconds',$3::int/1000)
        FROM lease l WHERE u.id='machine:e2b:'||l."operationId"||':'||l."previousActiveChunkIndex"
          AND l."previousActiveChunkIndex">l."lastSettledChunkIndex" AND l."previousPaidUntil"<=now()
          AND u.state='settled' AND u."metronomeCustomerId" IS NOT NULL AND u."metronomeIngestedAt" IS NULL
        RETURNING u.id
      ) UPDATE e2b_compute_leases SET "chunkIndex"=$2,"previousPaidUntil"="paidUntil",
        "previousActiveChunkIndex"="activeChunkIndex","activeChunkIndex"=$2,
        "previousActiveChunkStartedAt"="activeChunkStartedAt",
        "activeChunkStartedAt"=CASE WHEN "activeChunkIndex"=-1 THEN COALESCE("activeChunkStartedAt",now()) ELSE greatest(now(),"paidUntil") END,
        "paidUntil"=greatest(now(),"paidUntil")+$3::int*interval '1 millisecond',
        "renewalReviewAt"=CASE WHEN "sandboxId" IS NOT NULL THEN clock_timestamp()+interval '30 seconds' ELSE NULL END,
        ${CLEAR_RENEWAL_SQL},
        "pendingAt"=NULL,"pendingRunId"=NULL,"fundingOpenedAt"=NULL
        WHERE "operationId" IN (SELECT "operationId" FROM lease)
        RETURNING EXISTS (SELECT 1 FROM completed) AS queued`, [lease.operationId, index, MACHINE_CHUNK_MS])
      if (activation.rows[0]?.queued) armDueTimerSoon('billing-entitlements')
      if (activation.rowCount && !creation) {
        activated = index
        armDueTimerSoon('run-recovery')
      }
    }
    // A concurrent refusal may clear admission for the next attempt but must
    // leave evidence that this exact interval could already have settled.
    else await pool.query(`UPDATE e2b_compute_leases SET "pendingAt"=NULL,"pendingRunId"=NULL
      WHERE "operationId"=$1 AND "chunkIndex"=$2-1 AND "pendingRunId" IS NOT DISTINCT FROM $3::uuid`,
    [lease.operationId, index, claim.pendingRunId])
  }
  const { rows: [row] } = await pool.query<{ remainingMs: number; chunkIndex: number }>(
    `SELECT "activeChunkIndex" AS "chunkIndex",floor(extract(epoch FROM ("paidUntil"-clock_timestamp()))*1000)::int AS "remainingMs"
      FROM e2b_compute_leases WHERE "operationId"=$1`, [lease.operationId])
  // E2B rounds up to seconds. Use whole seconds and allow for provider request latency.
  const seconds = Math.floor((Math.min(requestedMs, row?.remainingMs ?? 0, MACHINE_CHUNK_MS + E2B_RENEW_LEAD_MS) - E2B_TIMEOUT_SAFETY_MS) / 1_000)
  // A refused renewal does not invalidate time that was already paid for.
  if (seconds < 1) throw refusal ?? new E2BKeyError('e2b_limit_reached', 'No active paid compute interval')
  return {
    timeoutMs: seconds * 1_000,
    payment: { kind: 'funded', operationId: lease.operationId, index: row.chunkIndex, ...(activated !== undefined ? { activated } : {}) },
  }
}

async function useE2BKeepAlivePayment(query: Pick<Pool, 'query'>, ownerId: string, payment: FundedKeepAlivePayment, observed = false, providerTimeoutAt?: Date) {
  const result = await query.query(`UPDATE e2b_compute_leases l SET "usedChunkIndex"=greatest("usedChunkIndex",$3),"renewalReviewAt"=NULL,
      "providerTimeoutAt"=$5::timestamptz,
      ${CLEAR_RENEWAL_SQL}
    WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3 AND ($4::boolean OR "paidUntil">clock_timestamp())
      AND EXISTS (SELECT 1 FROM hosted_usage u WHERE u.id='machine:e2b:'||l."operationId"||':'||$3::int
        AND u."executionOwnerId"=$2 AND u."usageWorkspaceId"=l."workspaceId" AND u.state='settled')`,
  [payment.operationId, ownerId, payment.index, observed, providerTimeoutAt ?? null])
  return result.rowCount === 1
}

/** Record possible external I/O before taking the APP lifecycle locks.
 * A rollback or a crashed process therefore cannot turn a sent request into
 * an apparently untouched prepayment. An expired ticket cannot send. */
async function prepareE2BKeepAliveDispatch(ownerId: string, payment: FundedKeepAlivePayment, inspect: () => Promise<SandboxInfo>) {
  if (!payment.baselineDeadline) {
    const waiting = await pool.query(`SELECT 1 FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3
      AND "renewalReviewAt">clock_timestamp() AND "renewalDispatchId" IS NULL AND "usedChunkIndex"<$3`,
    [payment.operationId, ownerId, payment.index])
    if (!waiting.rowCount) return
    payment.baselineDeadline = (await inspect()).endAt
  }
  const id = randomUUID()
  payment.dispatchId = id
  const marked = await pool.query(`UPDATE e2b_compute_leases SET "renewalDispatchId"=$4,
    "renewalDispatchUntil"=clock_timestamp()+interval '15 seconds',
    "renewalReviewAt"=clock_timestamp()+interval '30 seconds',"renewalBaselineDeadline"=$5
    WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3
      AND "renewalReviewAt">clock_timestamp() AND "renewalDispatchId" IS NULL AND "usedChunkIndex"<$3`,
  [payment.operationId, ownerId, payment.index, id, payment.baselineDeadline ?? null])
  if (!marked.rowCount) payment.dispatchId = undefined
}

async function lockE2BKeepAliveDispatch(query: Pick<Pool, 'query'>, ownerId: string, payment: FundedKeepAlivePayment) {
  const { rows: [row] } = await query.query<{ dispatchBefore: Date }>(`SELECT least("paidUntil",
    CASE WHEN $3=0 OR "usedChunkIndex">=$3 THEN "paidUntil" ELSE "renewalDispatchUntil" END) AS "dispatchBefore"
    FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3
      AND "paidUntil">clock_timestamp() AND ($3=0 OR "usedChunkIndex">=$3
        OR ("renewalDispatchId"=$4 AND "renewalDispatchUntil">clock_timestamp())) FOR UPDATE`,
  [payment.operationId, ownerId, payment.index, payment.dispatchId ?? null])
  return row && { dispatchBefore: row.dispatchBefore.getTime() }
}

async function releaseE2BKeepAlivePayment(ownerId: string, payment: FundedKeepAlivePayment) {
  if (payment.dispatchId) await pool.query(`UPDATE e2b_compute_leases SET "renewalDispatchId"=NULL,"renewalDispatchUntil"=NULL
    WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3 AND "renewalDispatchId"=$4`,
  [payment.operationId, ownerId, payment.index, payment.dispatchId])
  if (payment.activated !== undefined)
    await refundUnusedRenewal(ownerId, payment.operationId, payment.activated)
}

async function refundUnusedRenewal(ownerId: string, operationId: string, index: number, dispatchId?: string) {
  await pool.query(`WITH unused AS (
    UPDATE e2b_compute_leases SET "paidUntil"="previousPaidUntil","previousPaidUntil"=NULL,
      "activeChunkIndex"="previousActiveChunkIndex","activeChunkStartedAt"="previousActiveChunkStartedAt",
      "previousActiveChunkStartedAt"=NULL,"renewalReviewAt"=NULL,
      ${CLEAR_RENEWAL_SQL}
      WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3 AND "chunkIndex"=$3 AND "usedChunkIndex"<$3
        AND "lastSettledChunkIndex"<$3
        AND "renewalDispatchId" IS NOT DISTINCT FROM $5::uuid
        AND ($5::uuid IS NULL OR "renewalUnchangedAt"<clock_timestamp()-interval '29 seconds')
      RETURNING "workspaceId"
    ) UPDATE hosted_usage u SET ${VOID_HOSTED_USAGE_SET}
    FROM unused WHERE u.id=$4 AND u."usageWorkspaceId"=unused."workspaceId" AND u."executionOwnerId"=$2 AND u.state='settled'`,
  [operationId, ownerId, index, `machine:e2b:${operationId}:${index}`, dispatchId ?? null])
}

export async function reconcileE2BKeepAlivePayments() {
  if (!isCloudEdition()) return
  // A settled but unactivated interval never authorized an external request.
  await pool.query(`WITH due AS (
    SELECT l."operationId" FROM e2b_compute_leases l WHERE l."sandboxId" IS NOT NULL
      AND coalesce(l."fundingOpenedAt",l."pendingAt")<=clock_timestamp()-interval '5 minutes'
      AND EXISTS (SELECT 1 FROM hosted_usage u WHERE u.id='machine:e2b:'||l."operationId"||':'||(l."chunkIndex"+1)
        AND u."executionOwnerId"=l."ownerId" AND u."usageWorkspaceId"=l."workspaceId" AND u.state='settled')
    ORDER BY coalesce(l."fundingOpenedAt",l."pendingAt") LIMIT 20 FOR UPDATE SKIP LOCKED
  ), cancelled AS (
    UPDATE e2b_compute_leases l SET "chunkIndex"="chunkIndex"+1,"pendingAt"=NULL,"pendingRunId"=NULL,"fundingOpenedAt"=NULL
    FROM due WHERE l."operationId"=due."operationId" RETURNING l."operationId",l."ownerId",l."workspaceId",l."chunkIndex"
  ) UPDATE hosted_usage u SET ${VOID_HOSTED_USAGE_SET}
    FROM cancelled l WHERE u.id='machine:e2b:'||l."operationId"||':'||l."chunkIndex"
      AND u."executionOwnerId"=l."ownerId" AND u."usageWorkspaceId"=l."workspaceId" AND u.state='settled'`)
  const { rows } = await pool.query<{ operationId: string; ownerId: string; activeChunkIndex: number;
    sandboxId: string; providerScope: string; renewalDispatchId: string | null;
    renewalBaselineDeadline: Date | null; renewalUnchangedAt: Date | null }>(`WITH due AS (
      SELECT "operationId" FROM e2b_compute_leases WHERE "renewalReviewAt"<=clock_timestamp()
      ORDER BY "renewalReviewAt" LIMIT 20 FOR UPDATE SKIP LOCKED
    ) UPDATE e2b_compute_leases l SET "renewalReviewAt"=clock_timestamp()+interval '30 seconds'
      FROM due WHERE l."operationId"=due."operationId"
      RETURNING l."operationId",l."ownerId",l."activeChunkIndex",l."sandboxId",l."providerScope",
        l."renewalDispatchId",l."renewalBaselineDeadline",l."renewalUnchangedAt"`)
  for (const row of rows) {
    const { ownerId, operationId, activeChunkIndex: index, renewalDispatchId } = row
    if (!renewalDispatchId) {
      await refundUnusedRenewal(ownerId, operationId, index)
      continue
    }
    if (!row.renewalBaselineDeadline) continue
    try {
      const account = await e2bResourceAccount(ownerId, 'sandbox', row.sandboxId)
      if (account.scope !== row.providerScope) continue
      const observed = await Sandbox.getInfo(row.sandboxId, {
        apiKey: account.apiKey, requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, retries: 0,
      })
      if (observed.sandboxId !== row.sandboxId || !Number.isFinite(observed.endAt.getTime())) continue
      if (observed.endAt.getTime() !== row.renewalBaselineDeadline.getTime()) {
        await useE2BKeepAlivePayment(pool, ownerId, { kind: 'funded', operationId, index }, true, observed.endAt)
      } else if (row.renewalUnchangedAt) {
        await refundUnusedRenewal(ownerId, operationId, index, renewalDispatchId)
      } else {
        await pool.query(`UPDATE e2b_compute_leases SET "renewalUnchangedAt"=clock_timestamp()
          WHERE "operationId"=$1 AND "ownerId"=$2 AND "activeChunkIndex"=$3 AND "renewalDispatchId"=$4`,
        [operationId, ownerId, index, renewalDispatchId])
      }
    } catch (error) {
      // A failed Sandbox.getInfo read does not prove a renewal failed; the next 30s review cycle retries.
      console.warn('[cloud-computer] E2B renewal inspection failed; deferring to next review cycle', {
        operationId,
        sandboxId: row.sandboxId,
        ...safeErrorSummary(error),
      })
    }
  }
}

export async function e2bCreationTimeout(ownerId: string, providerScope: string, operationId: string, templateId: string,
  target: Target, requestedMs: number, verifiedSnapshot?: E2BComputeSpec): Promise<number> {
  if (!isCloudEdition()) return requestedMs
  const price = verifiedSnapshot ?? e2bTemplatePricing(templateId)
  if (!price) throw new E2BKeyError('e2b_template_unavailable', 'Verified E2B compute tier required')
  const { rows: [lease] } = await pool.query<Lease>(`INSERT INTO e2b_compute_leases AS l
    ("operationId","workspaceId","ownerId","providerScope","templateId",size,"hourlyMicroUsd","pricingVersion","cpuCount","memoryMB") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT("operationId") DO UPDATE SET "templateId"=l."templateId" WHERE
      (l."workspaceId",l."ownerId",l."providerScope",l."templateId",l.size,l."cpuCount",l."memoryMB")=
      (EXCLUDED."workspaceId",EXCLUDED."ownerId",EXCLUDED."providerScope",EXCLUDED."templateId",EXCLUDED.size,EXCLUDED."cpuCount",EXCLUDED."memoryMB")
    RETURNING l.*`, [operationId, target.workspaceId, ownerId, providerScope, templateId, price.size, price.hourlyMicroUsd, price.pricingVersion, price.cpuCount, price.memoryMB])
  if (!lease) throw unavailable()
  await paidTimeout(lease, target, requestedMs, true, true)
  // E2B fingerprints the entire create body. A settled first interval funds at
  // most five provider minutes, and retry submits exactly the same duration.
  return MACHINE_CHUNK_MS
}

/** Existing hosted sandboxes predate the compute ledger. Only a bound
 * installation resource with measured, recognized hardware can acquire one. */
async function adoptHostedE2BLease(ownerId: string, sandboxId: string, providerScope: string, info: SandboxInfo) {
  const specs = e2bPricingForHardware(info.cpuCount, info.memoryMB)
  if (!specs || providerScope === 'personal' || info.sandboxId !== sandboxId)
    throw new E2BKeyError('e2b_template_unavailable', 'Unverified E2B allocation geometry')
  const { rows: [placement, ambiguous] } = await pool.query<{ workspaceId: string }>(`SELECT "workspaceId" FROM cloud_machines
    WHERE "sandboxId"=$1 AND "ownerId"=$2
    UNION SELECT "workspaceId" FROM thread_machines WHERE "sandboxId"=$1 AND "ownerId"=$2 AND state<>'ended'`,
  [sandboxId, ownerId])
  if (!placement || ambiguous) throw unavailable()
  await pool.query(`INSERT INTO e2b_compute_leases
    ("operationId","workspaceId","ownerId","providerScope","templateId",size,"hourlyMicroUsd","pricingVersion","cpuCount","memoryMB","sandboxId")
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 FROM e2b_resource_accounts
    WHERE kind='sandbox' AND id=$11 AND "ownerId"=$3 AND scope=$4
    ON CONFLICT ("sandboxId") DO NOTHING`, [randomUUID(), placement.workspaceId, ownerId, providerScope, info.templateId,
    specs.size, specs.hourlyMicroUsd, specs.pricingVersion, specs.cpuCount, specs.memoryMB, sandboxId])
}

type E2BObservation = { providerScope: string; inspect: () => Promise<SandboxInfo> }

async function e2bSandboxTimeout(ownerId: string, sandboxId: string, requestedMs: number, renew = true, observe?: E2BObservation): Promise<{ timeoutMs: number; payment: KeepAlivePaymentState }> {
  if (!isCloudEdition()) return { timeoutMs: requestedMs, payment: { kind: 'untracked' } }
  const readLease = async () => (await pool.query<Lease & { runId: string | null }>(`SELECT l.*,
    (SELECT "runId" FROM thread_machines WHERE "ownerId"=l."ownerId" AND "workspaceId"=l."workspaceId"
      AND "sandboxId"=l."sandboxId" AND state<>'ended' ORDER BY "lastActiveAt" DESC LIMIT 1) AS "runId"
    FROM e2b_compute_leases l WHERE l."ownerId"=$1 AND l."sandboxId"=$2`, [ownerId, sandboxId])).rows[0]
  let lease = await readLease(), inspected = false
  if (!lease && renew && observe) {
    await adoptHostedE2BLease(ownerId, sandboxId, observe.providerScope, await observe.inspect())
    inspected = true
    lease = await readLease()
  }
  if (!lease || observe && lease.providerScope !== observe.providerScope) throw unavailable()
  return paidTimeout(lease, lease, requestedMs, renew, false, inspected ? undefined : observe?.inspect)
}

export async function readPaidE2BTimeout(ownerId: string, sandboxId: string, requestedMs: number) {
  return (await e2bSandboxTimeout(ownerId, sandboxId, requestedMs, false)).timeoutMs
}

/** Shared accounting for every provider action that can extend a paid lease. */
export async function prepareE2BProviderTime(ownerId: string, sandboxId: string, requestedMs: number, observe: E2BObservation, renew = true) {
  let baselineDeadline: Date | undefined
  const inspect = async () => { const info = await observe.inspect(); baselineDeadline = info.endAt; return info }
  const { timeoutMs: paidMs, payment } = await e2bSandboxTimeout(ownerId, sandboxId, requestedMs, renew, { ...observe, inspect }).catch((error: unknown) => {
    if (!renew && error instanceof E2BKeyError && error.code === 'e2b_limit_reached') return { timeoutMs: 0, payment: { kind: 'untracked' as const } }
    throw error
  })
  if (payment.kind === 'funded' && baselineDeadline) payment.baselineDeadline = baselineDeadline
  const deadline = Date.now() + paidMs
  return {
    begin: () => payment.kind === 'funded' ? prepareE2BKeepAliveDispatch(ownerId, payment, inspect) : Promise.resolve(),
    async apply<T>(query: Pick<PoolClient, 'query'>, send: (timeoutMs: number) => Promise<T>): Promise<{ result: T; deadline: number } | null> {
      const gate = payment.kind === 'funded' ? await lockE2BKeepAliveDispatch(query, ownerId, payment) : { dispatchBefore: Number.POSITIVE_INFINITY }
      const now = Date.now()
      if (!gate || gate.dispatchBefore <= now) return null
      const remaining = Math.floor((deadline - now) / 1_000) * 1_000
      if (remaining < 1) return null
      const result = await send(remaining)
      if (payment.kind === 'funded') await useE2BKeepAlivePayment(query, ownerId, payment, true, new Date(now + remaining))
      return { result, deadline }
    },
    cancel: () => payment.kind === 'funded' ? releaseE2BKeepAlivePayment(ownerId, payment) : Promise.resolve(),
  }
}

export async function withE2BProviderTime<T>(ownerId: string, sandboxId: string, requestedMs: number, observe: E2BObservation,
  send: (timeoutMs: number) => Promise<T>): Promise<T> {
  if (!isCloudEdition()) return send(requestedMs)
  const intent = await prepareE2BProviderTime(ownerId, sandboxId, requestedMs, observe)
  let sent = false
  try {
    await intent.begin()
    // The sweeper can skip this row while the SDK request is in flight. The
    // previously committed dispatch marker remains if this transaction fails.
    return await withPoolTransaction(pool, async client => {
      const applied = await intent.apply(client, timeoutMs => {
        sent = true
        return send(timeoutMs)
      })
      if (!applied) throw new E2BKeyError('e2b_limit_reached', 'The paid compute interval is awaiting reconciliation')
      return applied.result
    })
  } catch (error) {
    if (!sent || isE2bDefinitiveRefusal(error)) await intent.cancel()
    throw error
  }
}
