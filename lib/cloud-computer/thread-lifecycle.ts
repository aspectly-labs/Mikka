import 'server-only'
import { allocatedTaskProvider } from './task-compute-provider'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { ThreadMachineFence } from './thread-machines'
import { threadLifecycleProvider, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import { E2B_RENEW_LEAD_MS, E2B_REVIEW_TIMEOUT_MARGIN_MS, e2bCreationRecoveryAt, e2bCreateOperationUnstarted, settleE2BAwakeInterval, voidUnallocatedE2BCompute } from './e2b-compute-billing'
import { logThreadLifecycle, threadLifecycleErrorKind } from './thread-lifecycle-log'
import { taskActivityChanged } from '../factory/activity-live'
import { deviceSessionOpenSql } from '../device-presence'
import { jsonbSafeBigIntSql, jsonbSafeDoubleSql } from '../primitives/jsonb-predicates'
import {
  isTerminalRunStatus, isTimestampLive, lifecycleRetryDelayMs, timestampMs,
  type E2bProviderInfo, type ParkThreadMachineResult,
  type ThreadLifecycleDecision, type ThreadLifecycleStopCause, type ThreadMachineActionResult,
} from './machine-types'
import {
  canParkObservedPaused, CLOSED_TASK_RETENTION_MS, fenceOf, pendingCreation,
  THREAD_LIFECYCLE_LIMITS, THREAD_MACHINE_PROVIDER_MS, THREAD_MACHINE_REFRESH_MS,
  THREAD_MACHINE_RETENTION_MS, THREAD_MACHINE_STOP_GRACE_MS, threadMachineLifecycleDecision,
  type ThreadLifecycleMetadata, type ThreadLifecycleRow,
} from './thread-lifecycle-decision'

export const THREAD_MACHINE_IDLE_MS = THREAD_LIFECYCLE_LIMITS.idleMs
/** A restore with no live provisioning lease wakes at this cadence; the
 * persisted operationId lets the same callback recover a lost create ACK. */
export const THREAD_MACHINE_RESTORE_MS = THREAD_LIFECYCLE_LIMITS.restoreMs

export {
  CLOSED_TASK_RETENTION_MS, THREAD_MACHINE_RETENTION_MS, threadMachineLifecycleDecision, type ThreadLifecycleRow,
} from './thread-lifecycle-decision'

const CLAIM_MS = 60_000
type Actor = { userId: string; workspaceId: string }
type Dependencies = {
  provider: Pick<typeof threadLifecycleProvider, 'info'> & {
    keepAlive?(sandboxId: string, ownerId: string, timeoutMs: number, renew?: boolean): Promise<number | void>
  } & Partial<Pick<typeof threadLifecycleProvider, 'findCreated' | 'prepareKeepAlive'>>
  park: (pool: Pool, actor: Actor, runId: string, fence: ThreadMachineFence) => Promise<ParkThreadMachineResult | void>
  end: (pool: Pool, actor: Actor, runId: string, fence: ThreadMachineFence) => Promise<Pick<ThreadMachineActionResult, 'state'> | void>
  acknowledgeStop: (pool: Pool, actor: Actor, runId: string) => Promise<boolean>
  stop: (pool: Pool, actor: Actor, row: ThreadLifecycleRow, cause: ThreadLifecycleStopCause, claimId: string, now: number) => Promise<boolean>
  recover: (pool: Pool, actor: Actor, row: ThreadLifecycleRow, now: number) => Promise<void>
  settleAwake?: typeof settleE2BAwakeInterval
  now: () => number
}

const runtime: Dependencies = {
  provider: threadLifecycleProvider, now: Date.now,
  park: async (pool, actor, runId, fence) => (await import('./thread-machines')).parkThreadMachine(pool, actor, runId, undefined, undefined, undefined, fence),
  end: async (pool, actor, runId, fence) => (await import('./thread-machines')).threadMachineAction(pool, actor, runId, 'end', fence),
  acknowledgeStop: async (pool, actor, runId) => (await import('./thread-machines')).acknowledgeQueuedThreadStop(pool, actor, runId),
  stop: async (...args) => (await import('./thread-machine-actions')).requestLifecycleStop(...args),
  recover: async (_pool, actor, _row, now) => (await import('@/lib/run-leases')).reclaimLostRuns(actor.userId, new Date(now)),
  settleAwake: settleE2BAwakeInterval,
}

type ReconcileCtx = {
  pool: Pool; actor: Actor; runId: string; row: ThreadLifecycleRow; deps: Dependencies
  now: number; token: string; claimUntil: number
  observed: { owner: string; observedStatus: string; observedStop: boolean; observedClosed: boolean }
  standalone?: boolean; phase: string; providerOutcome: string; committedTransition?: () => void
  finish: (metadata: Record<string, unknown>, due: number | null, client?: Pick<PoolClient, 'query'>) => Promise<false | number>
}

async function keepAliveThreadMachine(ctx: ReconcileCtx, due: number, reason: string, observedDeadline: number | null): Promise<false | number> {
  const { pool, actor, runId, row, deps, now, token } = ctx
  const canFund = !row.stopRequestedAt && !['stop_pending', 'task_closed', 'execution_lease_lost', 'provider_paused'].includes(reason)
  const reviewCovered = reason === 'human_review' && observedDeadline !== null && observedDeadline >= due
  const requestedMs = reason === 'human_review'
    ? Math.min(THREAD_MACHINE_PROVIDER_MS, Math.max(1, due - deps.now()) + E2B_REVIEW_TIMEOUT_MARGIN_MS)
    : THREAD_MACHINE_PROVIDER_MS
  const prepared = reviewCovered ? undefined
    : await deps.provider.prepareKeepAlive?.(row.sandboxId!, actor.userId, requestedMs, canFund)
  // A static provider timeout cannot resume a paused VM. Hold the same
  // run→machine lock order as resume/adopt while extending this exact epoch.
  let preservePayment = false
  let client: PoolClient
  try {
    await prepared?.begin()
    client = await pool.connect()
  } catch (error) {
    await prepared?.cancel()
    throw error
  }
  try {
    await client.query('BEGIN')
    const run = (await client.query('SELECT status,"stopRequestedAt","stopReason" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])).rows[0]
    const current = (await client.query(`SELECT state,epoch,"sandboxId",lifecycle FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!current || current.epoch !== row.epoch || current.sandboxId !== row.sandboxId || current.lifecycle.reconcileId !== token || ['paused', 'ended'].includes(current.state)) {
      await client.query('COMMIT')
      return now + 1
    }
    if (reason === 'human_review') {
      const valid = await client.query(`SELECT 1 FROM coding_review_sessions s
        WHERE s."runId"=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3 AND s."sandboxId"=$4
          AND s."machineEpoch"=$5 AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp() LIMIT 1`,
      [runId, actor.userId, actor.workspaceId, row.sandboxId, row.epoch])
      if (!valid.rowCount || run?.stopRequestedAt || run?.stopReason === 'device_lost'
        || !['succeeded', 'failed', 'paused'].includes(run?.status)) {
        const next = await ctx.finish({ phase: 'needs_reconciliation', reason: 'review_authority_changed' }, now, client)
        await client.query('COMMIT')
        return next
      }
    }
    const stopping = Boolean(run?.stopRequestedAt)
    let renewedDeadline: number | null | undefined
    if (!reviewCovered && !(stopping && canFund)) {
      try {
        renewedDeadline = prepared ? await prepared.apply(client)
          : (await deps.provider.keepAlive?.(row.sandboxId!, actor.userId, requestedMs, !stopping)) ?? undefined
        preservePayment = renewedDeadline !== null
      } catch (error) {
        // Provider receipt may have been lost. The durable dispatch marker
        // survives the APP rollback and recovery will inspect the deadline.
        preservePayment = true
        throw error
      }
    }
    const providerDeadline = renewedDeadline ?? observedDeadline ?? (prepared ? deps.now() : deps.now() + THREAD_MACHINE_PROVIDER_MS)
    const renewalAt = stopping || reviewCovered ? due : Math.max(deps.now() + 5_000, providerDeadline - E2B_RENEW_LEAD_MS + 3_000)
    if (!reviewCovered && (renewedDeadline != null || !prepared && !stopping)) ctx.providerOutcome = 'timeout_renewed'
    const next = await ctx.finish({ phase: reason === 'human_review' ? 'review_resumed' : reason === 'provisioning' ? 'provisioning' : 'active', reason, failures: 0, providerDeadline }, Math.min(due, renewalAt), client)
    await client.query('COMMIT')
    ctx.committedTransition?.()
    ctx.committedTransition = undefined
    return next
  } catch (error) {
    ctx.committedTransition = undefined
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
    if (!preservePayment) await prepared?.cancel()
  }
}

async function settleMissing(ctx: ReconcileCtx) {
  const { row, actor, runId, token, observed, deps } = ctx
  if (!row.operationId) throw new Error('Missing machine operation')
  const { failUnclaimedCloudStart } = await import('../run-leases')
  const ended = await failUnclaimedCloudStart(actor, runId, new Error('Cloud machine unavailable'), {
    epoch: row.epoch, reconcileId: token, sandboxId: row.sandboxId, operationId: row.operationId,
  })
  return ended ? false : ctx.finish(observed, deps.now() + CLAIM_MS)
}

async function recoverPendingThreadCreation(ctx: ReconcileCtx): Promise<{ done: true; result: false | number } | { done: false; provider: E2bProviderInfo }> {
  const { pool, actor, runId, row, deps, now, token, claimUntil } = ctx
  const recoveryAt = await e2bCreationRecoveryAt(actor.userId, row.operationId!)
  if (recoveryAt !== undefined && recoveryAt >= now)
    return { done: true, result: await ctx.finish({ phase: row.lifecycle.phase ?? 'create_requested', reason: 'creation_provider_deadline' }, recoveryAt + 1) }
  const created = await deps.provider.findCreated!(runId, actor.workspaceId, row.operationId!, actor.userId)
  if (!created) {
    // A list response may briefly lag allocation creation. Reconfirm once
    // on a persisted deadline, keeping both the intent and an honest UI.
    const observedAt = deps.now(), missingAt = row.lifecycle.creationMissingAt ?? observedAt
    const missing = await pool.query(`UPDATE thread_machines SET state=CASE WHEN state='ended' THEN state ELSE 'error' END
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND lifecycle->>'reconcileId'=$5
        AND "operationId"=$6 AND "sandboxId" IS NULL
        AND ("workerLeaseUntil" IS NULL OR "workerLeaseUntil"<=to_timestamp($7::double precision/1000)) RETURNING state`,
    [runId, actor.userId, actor.workspaceId, row.epoch, token, row.operationId, observedAt])
    if (!missing.rowCount) return { done: true, result: now + 1 }
    row.state = missing.rows[0].state
    if (observedAt >= missingAt + THREAD_MACHINE_STOP_GRACE_MS) {
      await voidUnallocatedE2BCompute(actor.userId, row.operationId!, true)
      if (ctx.standalone) return { done: true, result: await settleMissing(ctx) }
    }
    ctx.providerOutcome = 'missing'
    await (await import('@/lib/live/panels')).runChanged(pool, runId)
    return { done: true, result: await ctx.finish({ phase: 'needs_reconciliation', reason: 'creation_cleanup_unconfirmed', creationMissingAt: missingAt },
      observedAt < missingAt + THREAD_MACHINE_STOP_GRACE_MS ? missingAt + THREAD_MACHINE_STOP_GRACE_MS : null) }
  }
  const metadata: ThreadLifecycleMetadata = { phase: created.state === 'paused' ? 'paused' : 'created', reason: 'creation_recovered',
    computeSource: created.state === 'running' ? 'provider_started_at_estimate' : 'unconfirmed_creation_interval',
    ...(created.state === 'paused' ? { pausedAt: now } : {}) }
  // Discovery proves the allocation identity, not that this callback still
  // owns it. Clear the expired bootstrap token only with the same operation
  // and claim so a late create response cannot finish a replacement epoch.
  const restored = await pool.query(`WITH parent AS MATERIALIZED (SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=$7,
      state=CASE WHEN state='ended' THEN state ELSE $8::text END,
      "runningSince"=CASE WHEN $8::text='running' THEN COALESCE("runningSince",to_timestamp($9::double precision/1000)) ELSE NULL END,
      "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"restoreStartedAt"=NULL,
      "snapshotState"=CASE WHEN state='restore' AND "snapshotState"='ready' THEN 'failed' ELSE "snapshotState" END,
      lifecycle=(lifecycle-'creationMissingAt')||$10::jsonb||CASE WHEN state='ended' THEN '{"phase":"retire_requested"}'::jsonb ELSE '{}'::jsonb END
    FROM parent WHERE m."runId"=parent.id AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND lifecycle->>'reconcileId'=$5
      AND "operationId"=$6 AND "sandboxId" IS NULL
      AND ("workerLeaseUntil" IS NULL OR "workerLeaseUntil"<=to_timestamp($11::double precision/1000))
    RETURNING state,"runningSince","computeSeconds",lifecycle`,
  [runId, actor.userId, actor.workspaceId, row.epoch, token, row.operationId, created.sandboxId, created.state, created.startedAt,
    JSON.stringify(metadata), deps.now()])
  if (!restored.rowCount) return { done: true, result: now + 1 }
  row.sandboxId = created.sandboxId
  Object.assign(row, restored.rows[0], { workerLeaseId: null, workerLeaseUntil: null })
  taskActivityChanged(pool, runId)
  const provider: E2bProviderInfo = created.state === 'paused' ? { state: 'paused', endAt: null } : { state: 'running', endAt: created.endAt }
  logThreadLifecycle(row, { phase: row.lifecycle.phase, reason: 'creation_recovered', provider: created.state, deadline: claimUntil,
    computeSeconds: row.computeSeconds, computeSource: row.lifecycle.computeSource })
  await (await import('@/lib/live/panels')).runChanged(pool, runId)
  if (ctx.standalone && row.stopRequestedAt) return { done: true, result: await ctx.finish(ctx.observed, now) }
  if (!ctx.standalone && created.state === 'paused' && row.state !== 'ended' && canParkObservedPaused(row, now))
    await deps.park(pool, actor, runId, fenceOf(row))
  return { done: false, provider }
}

async function applyLifecycleDecision(ctx: ReconcileCtx, provider: E2bProviderInfo | null, decision: ThreadLifecycleDecision): Promise<false | number> {
  const { pool, actor, runId, row, deps, now, token } = ctx
  if (decision.action === 'retire') {
    ctx.phase = 'retire_failed'
    const result = await deps.end(pool, actor, runId, { ...fenceOf(row), ...(row.state === 'ended' ? {} : { requireClosedTask: true, requireArchived: true }) })
    if (result && result.state !== 'ended')
      return ctx.finish({ phase: 'needs_reconciliation', reason: 'retirement_guard_refused' }, now + THREAD_MACHINE_REFRESH_MS)
    if (result?.state === 'ended') return false
    ctx.providerOutcome = 'kill_ack'
    // end clears sandboxId only after provider acknowledgement; its own
    // fenced write is authoritative, so do not overwrite it with this row.
    return await ctx.finish({ phase: 'retired', reason: decision.reason, failures: 0 }, null)
  }
  if (decision.action === 'pause') {
    ctx.phase = 'pause_failed'
    const parked = await deps.park(pool, actor, runId, { ...fenceOf(row), ...(decision.reason === 'stop_unacknowledged' ? { suspendAfterStop: true } : {}) })
    if (parked?.reviewHeldUntil !== undefined)
      return await ctx.finish({ phase: 'review_resumed', reason: 'human_review', failures: 0 }, parked.reviewHeldUntil)
    ctx.providerOutcome = 'pause_ack'
    if (isTerminalRunStatus(row.status)) await pool.query(`UPDATE suggestion_executions SET status=$2,"endedAt"=COALESCE("endedAt",now()) WHERE "runId"=$1`,
      [runId, row.status === 'succeeded' ? 'done' : row.status === 'cancelled' ? 'stopped' : row.status])
    const pausedAt = row.lifecycle.pausedAt ?? now
    return await ctx.finish({ phase: decision.reason === 'stop_unacknowledged' ? 'needs_reconciliation' : 'paused', reason: decision.reason, failures: 0, pausedAt },
      pausedAt + (row.taskClosed ? CLOSED_TASK_RETENTION_MS : THREAD_MACHINE_RETENTION_MS))
  }
  if (decision.action === 'stop' || decision.action === 'recover') {
    if (decision.action === 'recover') await deps.recover(pool, actor, row, now)
    if (!await deps.stop(pool, actor, row, decision.reason, token, deps.now()))
      return ctx.finish({ phase: 'needs_reconciliation', reason: 'execution_condition_changed' }, deps.now() + 1)
    ctx.observed.observedStop = true
    const stopAt = deps.now() + THREAD_MACHINE_STOP_GRACE_MS
    if (provider?.state === 'running' && row.state === 'running') return await keepAliveThreadMachine(ctx, stopAt, decision.reason, provider.endAt)
    return await ctx.finish({ phase: 'needs_reconciliation', reason: decision.reason, observedStop: true }, stopAt)
  }
  if (decision.action === 'keep') return await keepAliveThreadMachine(ctx, decision.at, decision.reason, provider?.endAt ?? null)
  if (decision.action === 'missing') {
    const missing = await pool.query(`UPDATE thread_machines SET state='error',"runningSince"=NULL,
        lifecycle=lifecycle||jsonb_build_object('providerMissingReceipt',$4::text),
        "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0)
      WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND lifecycle->>'reconcileId'=$4 AND state<>'ended'
        AND "ownerId"=$5 AND "workspaceId"=$6`, [runId, row.epoch, row.sandboxId, token, actor.userId, actor.workspaceId])
    if (missing.rowCount) {
      const missingObservedAt = typeof row.lifecycle.providerMissingAt === 'number' && Number.isFinite(row.lifecycle.providerMissingAt)
        ? row.lifecycle.providerMissingAt : now
      await (deps.settleAwake ?? settleE2BAwakeInterval)(actor.userId, row.sandboxId!, new Date(missingObservedAt), undefined, {
        runId: row.runId, expectedEpoch: row.epoch, expectedStates: ['error'],
      })
      taskActivityChanged(pool, runId)
      await (await import('@/lib/live/panels')).runChanged(pool, runId)
      if (ctx.standalone && !(row.snapshotState === 'ready' && row.filesystemSnapshotId && threadSnapshotsEnabled()) && decision.at === null) return await settleMissing(ctx)
    }
  }
  return await ctx.finish({ phase: ctx.standalone && !row.stopRequestedAt && row.sandboxId && decision.action === 'missing' ? 'resume_requested'
    : decision.reason === 'stage_handoff' ? 'handoff' : decision.reason === 'paused_retention' ? 'paused'
    : decision.reason === 'provisioning' ? 'provisioning' : decision.reason === 'retirement' && !row.sandboxId ? 'retired' : 'needs_reconciliation', reason: decision.reason, failures: 0,
    ...(decision.action === 'missing' ? { providerMissingAt: row.lifecycle.providerMissingAt ?? now } : {}),
    ...(provider?.state === 'paused' ? { pausedAt: row.lifecycle.pausedAt ?? now } : {}) }, decision.at)
}

/** Shared by the per-run Workflow and the existing deployment-owned recovery
 * timer. Every I/O attempt has a committed claim/deadline before it starts. */
export async function reconcileThreadMachine(pool: Pool, actor: Actor, runId: string, overrides: Partial<Dependencies> = {}): Promise<false | number> {
  const deps = { ...runtime, ...overrides }, now = deps.now()
  const row = (await pool.query<ThreadLifecycleRow>(`SELECT m.*,m."lifecycleAt"::text AS "lifecycleAtVersion",r.status,r."stopRequestedAt",r."stopReason",r."leaseExpiresAt",r."pauseReason",
      (SELECT max(s."expiresAt") FROM coding_review_sessions s WHERE s."runId"=m."runId" AND s."ownerId"=m."ownerId"
        AND s."workspaceId"=m."workspaceId" AND s."sandboxId"=m."sandboxId" AND s."machineEpoch"=m.epoch
        AND s."machineOperationId"=m."operationId" AND s."deviceId"=m."deviceId" AND s."taskId"=m."issueId"
        AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()) AS "reviewExpiresAt",
      COALESCE(r.report->'safePoint'->>'session'='exited',false) AS "safeExit",
      (m."issueId" IS NOT NULL AND (i.id IS NULL OR i.status IN ('done','canceled','duplicate')
        OR i.content->'attrs'->'mikka'->>'deletedAt' IS NOT NULL)) AS "taskClosed",
      COALESCE(r.report->'safePoint'->>'session'='exited' AND r.report->'safePoint'->>'checkpoint'='ready'
        AND c."unavailableReason" IS NULL
        AND r.report->'safePoint'->>'checkpointTakenAt'=to_char(c."takenAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND r.report->'safePoint'->>'observedAt'>=r.report->'safePoint'->>'checkpointTakenAt'
        AND r.report->'safePoint'->>'observedAt'<=to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),false) AS "checkpointReady"
    FROM thread_machines m JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."ownerId"
    LEFT JOIN issues i ON i.id=m."issueId" LEFT JOIN run_checkpoints c ON c."runId"=r.id AND c."userId"=r."userId"
    WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3`, [runId, actor.userId, actor.workspaceId])).rows[0]
  if (!row || (row.state === 'ended' && !row.sandboxId && row.lifecycle.phase === 'transferred')) return false
  // A replay of the legacy monitor is not new task demand. Share the stored
  // deadline with recovery so two sequential callbacks cannot both renew a
  // VM, and provider failures respect their persisted backoff.
  const unchanged = row.lifecycle.observedStatus === row.status && row.lifecycle.observedStop === Boolean(row.stopRequestedAt)
    && row.lifecycle.observedClosed === row.taskClosed
  const stranded = row.status === 'queued' && !row.leaseExpiresAt && !row.issueId && (!row.deviceId || row.sandboxId) && row.operationId &&
    ['paused', 'error'].includes(row.state) && !isTimestampLive(row.workerLeaseUntil, now) &&
    (row.lifecycleAt === null || row.lifecycle.reason === 'paused_retention')
  if (unchanged && !stranded && !isTimestampLive(row.lifecycle.reconcileUntil ?? null, now)) {
    if (row.lifecycleAt === null) return false
    const due = timestampMs(row.lifecycleAt)
    if (due > now) return due
  }
  const token = randomUUID(), claimUntil = now + CLAIM_MS
  const claimed = await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('owner','run-recovery','reconcileId',$6::text,'reconcileUntil',$7::double precision,
        'reconcileVersion',COALESCE(${jsonbSafeBigIntSql('lifecycle', 'reconcileVersion')},0)+1),
      "lifecycleAt"=to_timestamp($7::double precision/1000)
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "sandboxId" IS NOT DISTINCT FROM $5::text
      AND COALESCE(${jsonbSafeDoubleSql('lifecycle', 'reconcileUntil')},0)<=$8::double precision
      AND "lifecycleAt" IS NOT DISTINCT FROM $9::timestamptz
      AND COALESCE(${jsonbSafeBigIntSql('lifecycle', 'reconcileVersion')},0)=$10::bigint RETURNING "runId"`,
  [runId, actor.userId, actor.workspaceId, row.epoch, row.sandboxId, token, claimUntil, now, row.lifecycleAtVersion, row.lifecycle.reconcileVersion ?? 0])
  if (!claimed.rowCount) return row.lifecycle.reconcileUntil && row.lifecycle.reconcileUntil > now ? row.lifecycle.reconcileUntil : now + 1

  const observed = { owner: 'run-recovery', observedStatus: row.status, observedStop: Boolean(row.stopRequestedAt), observedClosed: row.taskClosed }
  const ctx: ReconcileCtx = {
    pool, actor, runId, row, deps, now, token, claimUntil, observed, phase: 'needs_reconciliation', providerOutcome: 'not_observed',
    finish: async (metadata, due, client = pool) => {
      const result = await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||$7::jsonb,
          "lifecycleAt"=CASE WHEN $8::double precision IS NULL THEN NULL ELSE to_timestamp($8::double precision/1000) END
        WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "sandboxId" IS NOT DISTINCT FROM $5::text
          AND lifecycle->>'reconcileId'=$6 AND (state<>'ended' OR $9::boolean) RETURNING "runId"`,
      [runId, actor.userId, actor.workspaceId, row.epoch, row.sandboxId, token, JSON.stringify({ ...observed, ...metadata }), due, row.state === 'ended'])
      if (result.rowCount && metadata.phase !== undefined && (metadata.phase !== row.lifecycle.phase || metadata.reason !== row.lifecycle.reason)) {
        const emit = () => logThreadLifecycle(row, { phase: metadata.phase, reason: metadata.reason, deadline: due, provider: ctx.providerOutcome,
          computeSeconds: Number(row.computeSeconds) + (row.runningSince ? Math.max(0, deps.now() - timestampMs(row.runningSince)) / 1_000 : 0),
          computeSource: row.lifecycle.computeSource })
        if (client === pool) emit()
        else ctx.committedTransition = emit
      }
      // The registering host can disappear before its queue wake. A committed
      // park has also released the bootstrap lease and can replay the same receipt.
      if (result.rowCount && client === pool && metadata.phase === 'paused' && !row.issueId &&
        row.status === 'succeeded' && row.safeExit && !row.stopRequestedAt) {
        await (await import('../run-completion-effects')).wakeThreadDelivery(actor.userId, runId)
      }
      return result.rowCount ? due ?? false : now + 1
    },
  }
  return reconcileClaimedMachine(ctx)
}

async function reconcileClaimedMachine(ctx: ReconcileCtx): Promise<false | number> {
  const { pool, actor, runId, row, deps, now, token, observed } = ctx
  try {
    if (allocatedTaskProvider(row) === 'cloudflare') {
      ctx.phase = 'sponsored_reconcile_failed'
      const { reconcileSponsoredTaskMachine } = await import('./sponsored-lifecycle')
      const due = await reconcileSponsoredTaskMachine(pool, actor, runId, row, now)
      return await ctx.finish({ failures: 0 }, due || null)
    }
    const preDecision = threadMachineLifecycleDecision(row, null, now)
    if (preDecision.reason === 'human_review_resume')
      return await ctx.finish({ phase: 'review_resume_requested', reason: 'human_review_resume', failures: 0 }, preDecision.at)
    if (row.status === 'queued' && row.stopRequestedAt && !row.issueId && row.sandboxId && row.workerLeaseId) {
      // Registration owns the bootstrap until its failure handler releases it.
      // Forced suspension would wait for a native exit from an unclaimed run.
      if (isTimestampLive(row.workerLeaseUntil, now)) return await ctx.finish(observed, timestampMs(row.workerLeaseUntil) + 1)
      const { releaseStoppedRegistration } = await import('./thread-machines')
      await releaseStoppedRegistration(pool, actor, runId, row.workerLeaseId, true)
    }
    if (row.status === 'queued' && row.stopRequestedAt && await deps.acknowledgeStop(pool, actor, runId)) {
      // The host ended this attempt. A retained Thread machine is due for
      // parking under its new terminal state.
      return false
    }
    const standalone = row.status === 'queued' && !row.issueId && !row.leaseExpiresAt && row.state !== 'ended' &&
      await (await import('../tenant-data/thread-bindings')).standaloneRunBound(pool, actor.userId, actor.workspaceId, runId)
    ctx.standalone = Boolean(standalone)
    if (standalone && isTimestampLive(row.workerLeaseUntil, now)) return await ctx.finish(observed, timestampMs(row.workerLeaseUntil) + 1)
    // The host may have committed the queue receipt and exited before wake.
    // Only the untouched pending binding can start through this path.
    if (standalone && !row.stopRequestedAt && row.state === 'starting' &&
      row.snapshotId === 'pending' && !row.deviceId && !row.sandboxId && !row.workerLeaseId && !row.workerLeaseUntil) {
      const { startThreadMachine } = await import('../run-leases')
      await startThreadMachine(actor, runId, false, 'standalonePending')
      return ctx.finish(observed, deps.now() + CLAIM_MS)
    }
    let provider: E2bProviderInfo | null = null
    if (!row.sandboxId && !isTimestampLive(row.workerLeaseUntil, now) && pendingCreation(row) && row.operationId && deps.provider.findCreated) {
      // A create interrupted before its first external request must not wait
      // for provider-discovery grace or rotate identity. Reuse the original
      // operation ID; a competing reservation fences this callback off.
      if (standalone && !row.stopRequestedAt && await e2bCreateOperationUnstarted(actor.userId, actor.workspaceId, row.operationId)) {
        const { startThreadMachine } = await import('../run-leases')
        await startThreadMachine(actor, runId, false)
        return ctx.finish({ phase: 'create_requested', reason: 'creation_unstarted_retry' }, deps.now() + CLAIM_MS)
      }
      const recovered = await recoverPendingThreadCreation(ctx)
      if (recovered.done) return recovered.result
      provider = recovered.provider
    }
    if (standalone && row.lifecycle.phase === 'resume_requested') ctx.phase = 'resume_requested'
    provider ??= row.sandboxId ? await deps.provider.info(row.sandboxId, actor.userId) : null
    ctx.providerOutcome = provider?.state ?? 'not_observed'
    // Discovery, interrupted registration and transfer all converge here.
    // A missing VM gets the same grace period as a lost create response.
    const restore = row.snapshotState === 'ready' && row.filesystemSnapshotId && threadSnapshotsEnabled()
    if (standalone && !row.stopRequestedAt && row.sandboxId && (provider?.state !== 'missing' || restore)) {
      // A successful registration releases the worker lease before claim.
      // A paused VM or a closed device session still needs a new wake.
      const interrupted = !row.deviceId || row.workerLeaseId || row.lifecycle.phase === 'resume_requested'
      const disconnected = !interrupted && provider?.state === 'running' &&
        (await pool.query(`SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND NOT ${deviceSessionOpenSql()}`,
          [row.deviceId, actor.userId])).rowCount === 1
      if (interrupted || disconnected || provider?.state === 'paused' || provider?.state === 'missing') {
        const { startThreadMachine } = await import('../run-leases')
        await startThreadMachine(actor, runId, false, {
          epoch: row.epoch, sandboxId: row.sandboxId, workerLeaseId: row.workerLeaseId ?? null, reconcileId: token,
          disconnected,
        })
        return ctx.finish(observed, deps.now() + CLAIM_MS)
      }
    }
    if (provider?.state === 'paused' && row.state === 'paused' && !row.issueId && isTerminalRunStatus(row.status) &&
      row.workerLeaseId && !isTimestampLive(row.workerLeaseUntil, now)) {
      // A previous observation committed paused but lost its park before
      // revoking the bootstrap token. Retry under the original lease fence.
      await deps.park(pool, actor, runId, { ...fenceOf(row), workerLeaseId: row.workerLeaseId })
    }
    if (provider && provider.state !== 'missing' && !isTimestampLive(row.workerLeaseUntil, now) && row.state !== 'ended' && row.state !== provider.state) {
      // Resume/pause may have succeeded before the response or DB commit was
      // lost. Observe control-plane state without connect or identity changes.
      const updated = await pool.query(`WITH parent AS MATERIALIZED (SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$6 FOR KEY SHARE)
        UPDATE thread_machines m SET state=$5,
          "computeSeconds"="computeSeconds"+CASE WHEN $5='paused' THEN COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0) ELSE 0 END,
          "runningSince"=CASE WHEN $5='paused' THEN NULL ELSE COALESCE("runningSince",now()) END,
          lifecycle=CASE WHEN $5='running' THEN lifecycle-'pausedAt' ELSE lifecycle END
        FROM parent WHERE m."runId"=parent.id AND epoch=$2 AND "sandboxId"=$3 AND lifecycle->>'reconcileId'=$4 AND state<>'ended' RETURNING "runningSince","computeSeconds"`,
      [runId, row.epoch, row.sandboxId, token, provider.state, actor.userId])
      if (!updated.rowCount) return now + 1
      row.state = provider.state; row.runningSince = updated.rows[0].runningSince; row.computeSeconds = updated.rows[0].computeSeconds
      taskActivityChanged(pool, runId)
      if (provider.state === 'running') delete row.lifecycle.pausedAt
      await (await import('@/lib/live/panels')).runChanged(pool, runId)
      if (provider.state === 'paused' && canParkObservedPaused(row, now)) await deps.park(pool, actor, runId, fenceOf(row))
    }
    if (provider?.state === 'paused' && !isTimestampLive(row.workerLeaseUntil, now) && row.state !== 'ended') {
      await (deps.settleAwake ?? settleE2BAwakeInterval)(actor.userId, row.sandboxId!, new Date(now), undefined, { runId: row.runId, expectedEpoch: row.epoch })
    }
    return await applyLifecycleDecision(ctx, provider, threadMachineLifecycleDecision(row, provider, now))
  } catch (error) {
    const failures = Math.min((row.lifecycle.failures ?? 0) + 1, 16), retryAt = deps.now() + lifecycleRetryDelayMs(failures)
    // Persist only closed diagnostics, never provider messages, URLs or bodies.
    console.error('Thread machine reconciliation failed', { runId, epoch: row.epoch, phase: ctx.phase, name: threadLifecycleErrorKind(error) })
    ctx.providerOutcome = 'unavailable'
    return ctx.finish({ phase: ctx.phase, reason: 'operation_failed', failures }, retryAt)
  }
}
