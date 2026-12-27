import 'server-only'
import type { SandboxInfo } from 'e2b'
import type { Pool, PoolClient } from 'pg'
import { withPoolTransaction } from '../db/pool-transaction'
import { pool } from '@/lib/db'
import { isCloudEdition } from '@/lib/edition'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { E2BKeyError } from '@/lib/secrets/flag'
import { e2bPricingForHardware } from './e2b-template-pricing'
import { e2bAwakeSecondsMicroUsd, MACHINE_CHUNK_MS } from './machine-pricing'
import { isE2bDefinitiveRefusal } from './machine-types'

export const VOID_HOSTED_USAGE_SET = `state='failed',"costMicroUsd"=0,"purchasedMicroUsd"=0,"planMicroUsd"=0,"planAllocations"='{}',"purchasedAllocations"='{}'`
export const CLEAR_RENEWAL_SQL = `"renewalDispatchId"=NULL,"renewalDispatchUntil"=NULL,"renewalUnchangedAt"=NULL,"renewalBaselineDeadline"=NULL`
export const e2bBillingUnavailable = () => new E2BKeyError('e2b_unavailable', 'E2B compute billing identity unavailable')

type E2BAwakeSettleFence = {
  runId?: string
  expectedEpoch?: number
  expectedStates?: readonly ('paused' | 'error')[]
  botWorkspaceId?: string
}

type OpenAwakeLease = {
  operationId: string; workspaceId: string; hourlyMicroUsd: number; paidUntil: Date; providerTimeoutAt: Date | null
  activeChunkIndex: number; activeChunkStartedAt: Date | null; previousPaidUntil: Date | null
  previousActiveChunkIndex: number | null; previousActiveChunkStartedAt: Date | null
  lastSettledChunkIndex: number; usedChunkIndex: number; clockNow: Date
}

async function checkAwakeSettleFence(tx: Pick<PoolClient, 'query'>, ownerId: string, sandboxId: string, fence?: E2BAwakeSettleFence) {
  if (fence?.runId && fence.expectedEpoch !== undefined) {
    const allowedStates = fence.expectedStates?.length ? [...fence.expectedStates] : ['paused']
    const fenced = await tx.query(
      `SELECT 1 FROM thread_machines
       WHERE "runId"=$1 AND "ownerId"=$2 AND "sandboxId"=$3 AND epoch=$4 AND state=ANY($5::text[])
       FOR SHARE`,
      [fence.runId, ownerId, sandboxId, fence.expectedEpoch, allowedStates],
    )
    if (!fenced.rowCount) return false
  }
  if (fence?.botWorkspaceId) {
    const botFenced = await tx.query(
      `SELECT 1 FROM cloud_machines
       WHERE "workspaceId"=$1 AND "ownerId"=$2 AND state='sleeping' AND ("sandboxId" IS NULL OR "sandboxId"=$3)
       FOR SHARE`,
      [fence.botWorkspaceId, ownerId, sandboxId],
    )
    if (!botFenced.rowCount) return false
  }
  return true
}

async function settleAwakeChunkWindow(
  tx: Pick<PoolClient, 'query'>,
  ownerId: string,
  lease: OpenAwakeLease,
  effectiveEnd: Date,
  chunkIndex: number,
  start: Date | null,
  endLimit: Date | null,
): Promise<number> {
  if (chunkIndex <= lease.lastSettledChunkIndex || !endLimit) return 0
  const chunkStart = start ?? new Date(endLimit.getTime() - MACHINE_CHUNK_MS)
  const effectiveStopMs = Math.min(effectiveEnd.getTime(), endLimit.getTime())
  const maxWindowSeconds = Math.min(
    Math.ceil(MACHINE_CHUNK_MS / 1_000),
    Math.max(0, Math.ceil((endLimit.getTime() - chunkStart.getTime()) / 1_000)),
  )
  const awakeSeconds = effectiveStopMs <= chunkStart.getTime()
    ? 0
    : Math.min(maxWindowSeconds, Math.max(0, Math.ceil((effectiveStopMs - chunkStart.getTime()) / 1_000)))
  const targetCost = e2bAwakeSecondsMicroUsd(lease.hourlyMicroUsd, awakeSeconds)
  const { hostedUsage } = await import('@/lib/abuse/runtime')
  const id = `machine:e2b:${lease.operationId}:${chunkIndex}`
  const res = await hostedUsage.adjustSettledMachineCost(id, lease.workspaceId, ownerId, targetCost, tx)
  if (awakeSeconds > 0) {
    const queued = await tx.query(`UPDATE hosted_usage SET "machineCompute"=jsonb_build_object('activeSeconds',$2::int),
      "metronomeDueAt"=now() WHERE id=$1 AND state='settled' AND "metronomeCustomerId" IS NOT NULL
      AND "metronomeIngestedAt" IS NULL AND "executionOwnerId"=$3 AND "usageWorkspaceId"=$4`,
    [id, awakeSeconds, ownerId, lease.workspaceId])
    if (queued.rowCount) armDueTimerAfterCommit(tx, 'billing-entitlements')
  }
  return res.refundedMicroUsd
}

async function settleE2BAwakeIntervalInTx(
  tx: Pick<PoolClient, 'query'>,
  ownerId: string,
  sandboxId: string,
  endedAt?: Date,
  fence?: E2BAwakeSettleFence,
): Promise<{ settled: boolean; refundedMicroUsd: number }> {
  const { rows: [meta] } = await tx.query<{ available: boolean }>(
    `SELECT to_regclass('e2b_compute_leases') IS NOT NULL AND to_regclass('hosted_usage') IS NOT NULL AS available`,
  )
  if (!meta?.available) return { settled: false, refundedMicroUsd: 0 }
  if (!await checkAwakeSettleFence(tx, ownerId, sandboxId, fence)) return { settled: false, refundedMicroUsd: 0 }

  const { rows: [lease] } = await tx.query<OpenAwakeLease>(
    `SELECT "operationId","workspaceId","hourlyMicroUsd","paidUntil","providerTimeoutAt","activeChunkIndex","activeChunkStartedAt",
      "previousPaidUntil","previousActiveChunkIndex","previousActiveChunkStartedAt","lastSettledChunkIndex","usedChunkIndex",
      clock_timestamp() AS "clockNow"
     FROM e2b_compute_leases
     WHERE "ownerId"=$1 AND "sandboxId"=$2 AND "activeChunkIndex">"lastSettledChunkIndex" AND "paidUntil" IS NOT NULL
     FOR UPDATE`,
    [ownerId, sandboxId],
  )
  if (!lease) return { settled: false, refundedMicroUsd: 0 }
  const effectiveEnd = endedAt ?? lease.clockNow
  let refundedMicroUsd = 0
  let settledThrough = lease.lastSettledChunkIndex
  if (
    lease.previousActiveChunkIndex !== null
    && lease.previousActiveChunkIndex > lease.lastSettledChunkIndex
    && lease.previousActiveChunkIndex < lease.activeChunkIndex
  ) {
    refundedMicroUsd += await settleAwakeChunkWindow(
      tx, ownerId, lease, effectiveEnd, lease.previousActiveChunkIndex, lease.previousActiveChunkStartedAt, lease.previousPaidUntil,
    )
    settledThrough = lease.previousActiveChunkIndex
  }
  // A renewal the provider never confirmed (the timeout request failed, or the process
  // stopped after funding it) bought no compute that is known to have run. Charge nothing
  // for it here and leave it unsettled with its renewal review, so the reconciler can
  // still refund it (or confirm it, and a later settlement bills its awake seconds).
  // Chunk 0 is confirmed by the sandbox's creation.
  if (lease.activeChunkIndex > 0 && lease.usedChunkIndex < lease.activeChunkIndex) {
    await tx.query(
      `UPDATE e2b_compute_leases
       SET "lastSettledChunkIndex"=greatest("lastSettledChunkIndex",$3::int),
         "paidUntil"=least("paidUntil",$4::timestamptz),
         "previousPaidUntil"=least("previousPaidUntil",$4::timestamptz)
       WHERE "operationId"=$1 AND "ownerId"=$2`,
      [lease.operationId, ownerId, settledThrough, effectiveEnd],
    )
    return { settled: true, refundedMicroUsd }
  }
  const activeEndLimit = lease.providerTimeoutAt && lease.providerTimeoutAt.getTime() < lease.paidUntil.getTime()
    ? lease.providerTimeoutAt
    : lease.paidUntil
  refundedMicroUsd += await settleAwakeChunkWindow(
    tx, ownerId, lease, effectiveEnd, lease.activeChunkIndex,
    lease.activeChunkStartedAt ?? new Date(lease.paidUntil.getTime() - MACHINE_CHUNK_MS), activeEndLimit,
  )
  await tx.query(
    `UPDATE e2b_compute_leases
     SET "lastSettledChunkIndex"="activeChunkIndex",
       "paidUntil"=least("paidUntil",COALESCE("providerTimeoutAt","paidUntil"),$3::timestamptz),
       "providerTimeoutAt"=NULL,
       "previousPaidUntil"=NULL,"previousActiveChunkIndex"=-1,"previousActiveChunkStartedAt"=NULL,
       "renewalReviewAt"=NULL,${CLEAR_RENEWAL_SQL}
     WHERE "operationId"=$1 AND "ownerId"=$2`,
    [lease.operationId, ownerId, effectiveEnd],
  )
  return { settled: true, refundedMicroUsd }
}

export async function settleE2BAwakeInterval(
  ownerId: string,
  sandboxId: string,
  endedAt?: Date,
  existingTx?: Pick<PoolClient, 'query'>,
  fence?: E2BAwakeSettleFence,
  database: Pick<Pool, 'connect'> = pool,
): Promise<{ settled: boolean; refundedMicroUsd: number }> {
  if (!isCloudEdition() || !sandboxId) return { settled: false, refundedMicroUsd: 0 }
  if (existingTx) return settleE2BAwakeIntervalInTx(existingTx, ownerId, sandboxId, endedAt, fence)
  return withPoolTransaction(database, client => settleE2BAwakeIntervalInTx(client, ownerId, sandboxId, endedAt, fence))
}

/** A terminal provider refusal or a killed, unexposed mismatch used no task compute. */
export async function voidUnallocatedE2BCompute(ownerId: string, operationId: string, expiredOnly = false, firstOnly = false) {
  if (!isCloudEdition()) return
  await pool.query(`WITH refused AS (
      UPDATE e2b_compute_leases SET "paidUntil"=NULL WHERE "operationId"=$1 AND "ownerId"=$2
        AND "sandboxId" IS NULL AND "chunkIndex"=0 AND "paidUntil" IS NOT NULL
        AND (NOT $4::boolean OR "paidUntil"<=now()) AND (NOT $5::boolean OR "creationAttempts"=1)
      RETURNING "workspaceId"
    ) UPDATE hosted_usage u SET ${VOID_HOSTED_USAGE_SET}
    FROM refused WHERE u.id=$3 AND u."usageWorkspaceId"=refused."workspaceId" AND u."executionOwnerId"=$2 AND u.state='settled'`,
  [operationId, ownerId, `machine:e2b:${operationId}:0`, expiredOnly, firstOnly])
}

export async function e2bInitialAllocationNeedsRecovery(ownerId: string, operationId: string) {
  if (!isCloudEdition()) return false
  const result = await pool.query(`SELECT 1 FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2
    AND ("sandboxId" IS NOT NULL OR ("chunkIndex"=0 AND "paidUntil"<=now())
      OR ("chunkIndex"=-1 AND coalesce("fundingOpenedAt","pendingAt")<=now()-interval '5 minutes'
        AND EXISTS (SELECT 1 FROM hosted_usage u WHERE u.id='machine:e2b:'||"operationId"||':0' AND u.state='settled')))`, [operationId, ownerId])
  return result.rowCount === 1
}

/** A crashed settlement never reached provider admission. Reclaim only
 * after its provisioning window, racing the normal activation on the same row. */
export async function releaseInterruptedE2BCreation(ownerId: string, operationId: string) {
  if (!isCloudEdition()) return false
  const id = `machine:e2b:${operationId}:0`
  const result = await pool.query(`WITH interrupted AS (
      UPDATE e2b_compute_leases l SET "chunkIndex"=0,"pendingAt"=NULL,"pendingRunId"=NULL,"fundingOpenedAt"=NULL
      WHERE l."operationId"=$1 AND l."ownerId"=$2 AND l."sandboxId" IS NULL AND l."chunkIndex"=-1
      AND l."paidUntil" IS NULL AND l."creationAttempts"=0 AND coalesce(l."fundingOpenedAt",l."pendingAt")<=now()-interval '5 minutes'
      AND EXISTS (SELECT 1 FROM hosted_usage u WHERE u.id=$3 AND u."executionOwnerId"=$2
        AND u."usageWorkspaceId"=l."workspaceId" AND u.state='settled')
      RETURNING l."workspaceId"
    ) UPDATE hosted_usage u SET ${VOID_HOSTED_USAGE_SET}
    FROM interrupted WHERE u.id=$3 AND u."executionOwnerId"=$2 AND u."usageWorkspaceId"=interrupted."workspaceId"
      AND u.state='settled'`, [operationId, ownerId, id])
  return result.rowCount === 1
}

export async function e2bCreationRecoveryAt(ownerId: string, operationId: string): Promise<number | undefined> {
  if (!isCloudEdition()) return
  const result = await pool.query<{ recoveryAt: Date | null }>(`SELECT coalesce(l."paidUntil",CASE WHEN EXISTS (SELECT 1 FROM hosted_usage u
      WHERE u.id='machine:e2b:'||l."operationId"||':0' AND u.state='settled')
      THEN coalesce(l."fundingOpenedAt",l."pendingAt")+interval '5 minutes' END) AS "recoveryAt"
    FROM e2b_compute_leases l WHERE "operationId"=$1 AND "ownerId"=$2 AND "sandboxId" IS NULL`, [operationId, ownerId])
  return result.rows[0]?.recoveryAt?.getTime()
}

export async function e2bSnapshotFallbackSafe(query: Pick<Pool, 'query'>, ownerId: string, operationId: string) {
  if (!isCloudEdition()) return true
  const result = await query.query(`SELECT 1 FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2
    AND ("paidUntil" IS NOT NULL OR "sandboxId" IS NOT NULL OR "pendingAt" IS NOT NULL
      OR EXISTS (SELECT 1 FROM hosted_usage u WHERE u.id='machine:e2b:'||"operationId"||':0' AND u.state='settled'))`, [operationId, ownerId])
  return !result.rowCount
}

/** Require two exact empty provider reads after the initial interval elapsed. */
export async function observeMissingE2BAllocation(ownerId: string, operationId: string) {
  const { rows: [row] } = await pool.query<{ confirmed: boolean }>(`UPDATE e2b_compute_leases
    SET "creationMissingAt"=coalesce("creationMissingAt",now()) WHERE "operationId"=$1 AND "ownerId"=$2
      AND "paidUntil"<=now()
    RETURNING "creationMissingAt"<=now()-interval '30 seconds' AS confirmed`, [operationId, ownerId])
  if (row?.confirmed) await voidUnallocatedE2BCompute(ownerId, operationId, true)
  return row?.confirmed === true
}

/** Only a confirmed-unused operation permits rotating its provider idempotency key. */
export async function e2bCanReplaceOperation(query: Pick<Pool, 'query'>, ownerId: string, operationId: string) {
  if (!isCloudEdition()) return false
  const existing = await query.query(`SELECT 1 FROM e2b_compute_leases WHERE "operationId"=$1 AND "ownerId"=$2
    AND (("sandboxId" IS NULL AND "chunkIndex"=0 AND "paidUntil" IS NULL)
      OR ("creationMissingAt"<=now()-interval '30 seconds' AND "paidUntil"<=now()))`, [operationId, ownerId])
  return existing.rowCount === 1
}

/** Before metering, Bot requests used a different create body and did not
 * identify the operation in provider metadata. Retire that exact, unmetered
 * key without attempting to adopt an unidentifiable sandbox. */
export async function canReplaceLegacyBotOperation(query: Pick<Pool, 'query'>, ownerId: string, operationId: string) {
  if (!isCloudEdition()) return false
  const result = await query.query(`SELECT 1 FROM e2b_resource_accounts a
    WHERE a.kind='operation' AND a.id=$1::uuid::text AND a."ownerId"=$2 AND a.scope<>'personal'
      AND NOT EXISTS (SELECT 1 FROM e2b_compute_leases l WHERE l."operationId"=$1::uuid)`, [operationId, ownerId])
  return result.rowCount === 1
}

/** Void only unambiguous invalid create requests. Lost responses keep the paid
 * operation so the existing provider reconciliation can safely look it up. */
export async function createPrepaidE2B<T>(ownerId: string, operationId: string, create: () => Promise<T>): Promise<T> {
  if (!isCloudEdition()) return create()
  const { rows: [attempt] } = await pool.query<{ creationAttempts: number }>(
    `UPDATE e2b_compute_leases SET "creationAttempts"="creationAttempts"+1 WHERE "operationId"=$1
      AND "ownerId"=$2 AND "paidUntil">now() RETURNING "creationAttempts"`, [operationId, ownerId])
  if (!attempt) throw new E2BKeyError('e2b_limit_reached', 'No settled interval authorizes E2B creation')
  try {
    return await create()
  } catch (error) {
    if (attempt.creationAttempts === 1 && isE2bDefinitiveRefusal(error))
      await voidUnallocatedE2BCompute(ownerId, operationId, false, true)
    throw error
  }
}

/** Historical create intents have no charge to verify. Their exact provider
 * listing and a recognised allocation permit pausing under the old scope. */
export async function isLegacyE2BThreadAllocation(ownerId: string, workspaceId: string, runId: string, operationId: string,
  scope: string, hardware: Pick<SandboxInfo, 'cpuCount' | 'memoryMB'>) {
  if (!isCloudEdition() || scope === 'personal' || !e2bPricingForHardware(hardware.cpuCount, hardware.memoryMB)) return false
  const result = await pool.query(`SELECT 1 FROM thread_machines m JOIN e2b_resource_accounts a
    ON a.kind='operation' AND a.id=m."operationId"::text AND a."ownerId"=m."ownerId" AND a.scope=$5
    WHERE m."runId"=$1 AND m."workspaceId"=$2 AND m."ownerId"=$3 AND m."operationId"=$4 AND m."sandboxId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM e2b_compute_leases l WHERE l."operationId"=m."operationId")`, [runId, workspaceId, ownerId, operationId, scope])
  return result.rowCount === 1
}

export async function recordE2BComputeSnapshot(ownerId: string, sandboxId: string, snapshotId: string) {
  if (!isCloudEdition()) return
  const result = await pool.query(`UPDATE e2b_resource_accounts a SET "computeTemplateId"=l."templateId",
    "computeCpuCount"=l."cpuCount","computeMemoryMB"=l."memoryMB"
    FROM e2b_compute_leases l WHERE a.kind='snapshot' AND a.id=$1 AND a."ownerId"=$2 AND l."ownerId"=$2
      AND l."sandboxId"=$3 AND a.scope=l."providerScope" AND (a."computeTemplateId" IS NULL OR (a."computeTemplateId",a."computeCpuCount",a."computeMemoryMB")
        IS NOT DISTINCT FROM (l."templateId",l."cpuCount",l."memoryMB"))`,
    [snapshotId, ownerId, sandboxId])
  if (result.rowCount !== 1) throw e2bBillingUnavailable()
}

export async function e2bSnapshotCompute(ownerId: string, snapshotId: string, scope: string) {
  const { rows: [row] } = await pool.query<{ templateId: string | null; cpuCount: number | null; memoryMB: number | null }>(
    `SELECT "computeTemplateId" AS "templateId", "computeCpuCount" AS "cpuCount", "computeMemoryMB" AS "memoryMB"
      FROM e2b_resource_accounts WHERE kind='snapshot' AND id=$1 AND "ownerId"=$2 AND scope=$3`, [snapshotId, ownerId, scope])
  const price = row?.cpuCount && row.memoryMB ? e2bPricingForHardware(row.cpuCount, row.memoryMB) : null
  return row?.templateId && price ? { templateId: row.templateId, price } : null
}
