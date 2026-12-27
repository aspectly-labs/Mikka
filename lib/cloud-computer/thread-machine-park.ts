import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { runChanged } from '../live/panels'
import { afterDatabaseCommit } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { jsonbSafeDoubleSql } from '../primitives/jsonb-predicates'
import { ComputerError } from '@/lib/computer/store'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { withDatabaseClient } from '../db'
import { settleE2BAwakeInterval } from './e2b-compute-billing'
import { logThreadLifecycle } from './thread-lifecycle-log'
import { threadSnapshotsEnabled } from './thread-lifecycle-provider'
import { saveWorkerTail } from './thread-worker-logs'
import { hostedSnapshot } from './sponsored-task'
import { captureE2BTaskWorkspace, portableTaskArchiveEnabled } from './e2b-task-workspace-archive'
import { prepareTaskWorkspaceArchive, publishTaskWorkspaceArchive, type TaskWorkspaceArchiveScope } from './task-workspace-archive-store'
import type { Actor } from './subagents'
import {
  cancelQuietly, isBoundThreadMachine, isTerminalRunStatus, isTimestampLive, lifecycleRetryDelayMs, timestampMs,
  type BoundThreadMachine, type ParkThreadMachineResult, type ThreadMachineRecord,
} from './machine-types'
import {
  COMPUTE_SECONDS_SQL,
  e2bSandboxOptions,
  releaseOwnedCloudflareTaskMachine,
  revokeDeviceTokens,
  THREAD_MACHINE_SQL,
  threadMachineArchiveProvider,
  type ThreadMachineFence,
} from './thread-machines'
import { reconcileCreatingSnapshot, takeThreadSnapshot } from './thread-machine-snapshots'

type LockedParkRow = BoundThreadMachine & { workspaceReady: boolean; requiresNativeExit: boolean; reviewHeldUntil?: never }
type LockedParkState = { reviewHeldUntil: number } | LockedParkRow | null
type ParkIntent = { sandboxId: string; epoch: number; failures: number }

async function reservePortableArchive(client: PoolClient, actor: Actor, runId: string, machine: BoundThreadMachine & { workspaceReady: boolean }): Promise<{ scope: TaskWorkspaceArchiveScope; attemptId: string } | null> {
  if (!machine.workspaceReady || machine.lifecycle?.portableWorkspaceRestorePending
    || !machine.issueId || !machine.repoId || machine.lifecycle?.portableWorkspaceCapture === 'ready' || !portableTaskArchiveEnabled()) return null
  if (Number(machine.lifecycle?.portableWorkspaceCaptureUntil) > Date.now()) throw new ComputerError(409, 'Task workspace archive is being saved')
  const { rows: [repo] } = await client.query<{ repoPath: string; remoteUrl: string | null }>('SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2', [machine.repoId, actor.userId])
  if (!repo?.remoteUrl) return null
  if (!repositoryBindingMatches(repo.repoPath, repo.remoteUrl)) throw new ComputerError(409, 'Portable task workspace repository authority unavailable')
  const attemptId = randomUUID()
  await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object(
    'portableWorkspaceCapture','pending','portableWorkspaceCaptureId',$4::text,'portableWorkspaceCaptureUntil',$5::bigint),
    "lifecycleAt"=to_timestamp($5::double precision/1000)
    WHERE "runId"=$1 AND epoch=$2 AND "operationId"=$3`, [runId, machine.epoch, machine.operationId, attemptId, Date.now() + 180_000])
  return { scope: { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: machine.issueId, repositoryKey: repo.repoPath }, attemptId }
}

async function capturePortableArchive(pool: Pool, actor: Actor, runId: string, machine: BoundThreadMachine, scope: TaskWorkspaceArchiveScope, mask: (text: string) => string) {
  const signal = AbortSignal.timeout(120_000)
  const { manifest, stream, dispose } = machine.snapshotId === hostedSnapshot
    ? await (await import('../eve/cloudflare-task-bridge')).captureOwnedCloudflareTaskWorkspace(pool, actor, runId, machine.operationId, mask, signal)
    : await captureE2BTaskWorkspace(await threadMachineArchiveProvider.connectRunning(actor.userId, machine.sandboxId), runId, mask, signal)
  try { return await prepareTaskWorkspaceArchive(pool, scope, manifest, stream, signal) }
  finally {
    void cancelQuietly(stream)
    await dispose()
  }
}

async function pauseBoundMachine(client: PoolClient, actor: Actor, runId: string, machine: BoundThreadMachine & { requiresNativeExit: boolean }, pause: (sandboxId: string) => Promise<unknown>, readTail: (sandboxId: string) => Promise<string | null>, inExistingTx: boolean) {
  const tail = machine.snapshotId === hostedSnapshot ? null : await readTail(machine.sandboxId)
  if (tail) await withDatabaseClient(client, async () =>
    saveWorkerTail(client, runId, tail, await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })))
  if (machine.snapshotId !== hostedSnapshot && !inExistingTx && threadSnapshotsEnabled() && !machine.requiresNativeExit)
    await withDatabaseClient(client, () => takeThreadSnapshot(client, actor, runId, machine))
  if (machine.snapshotId === hostedSnapshot) {
    const checkpoint = await releaseOwnedCloudflareTaskMachine(client, actor, runId, machine.operationId)
    if (checkpoint && checkpoint.instanceId === machine.sandboxId)
      await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredPreparedCheckpoint',$4::jsonb)
        WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND "operationId"=$5`,
      [runId, machine.epoch, machine.sandboxId, JSON.stringify(checkpoint), machine.operationId])
    return
  }
  await withDatabaseClient(client, () => pause(machine.sandboxId))
  await settleE2BAwakeInterval(actor.userId, machine.sandboxId, undefined, client)
}

async function lockMachineForPark(
  client: PoolClient,
  actor: Actor,
  runId: string,
  expectedFence: ThreadMachineFence | undefined,
  fenceOverride?: { epoch: number; sandboxId: string; operationId?: string },
): Promise<LockedParkState> {
  const run = (await client.query(THREAD_MACHINE_SQL.lockParkRun, [runId, actor.userId])).rows[0]
  const machine = (await client.query<ThreadMachineRecord>(`SELECT "sandboxId","snapshotId","operationId","deviceId","issueId","repoId","computeSeconds","runningSince",state,epoch,"workerLeaseUntil",lifecycle,"snapshotState","snapshotOperationId","filesystemSnapshotId","workerLeaseId" FROM thread_machines
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`, [runId, actor.userId, actor.workspaceId])).rows[0]
  const fence = fenceOverride ?? expectedFence
  if (!isBoundThreadMachine(machine) ||
    (expectedFence?.workerLeaseId && (machine.state !== 'paused' || machine.workerLeaseId !== expectedFence.workerLeaseId)) ||
    (fence && (machine.epoch !== fence.epoch || machine.sandboxId !== fence.sandboxId)) ||
    (fenceOverride?.operationId && machine.operationId !== fenceOverride.operationId)) {
    // Recovery ignores stale observations. A person's pause must acknowledge the binding it actually parked.
    if (expectedFence?.revokeReview) throw new ComputerError(409, 'Thread machine changed before it could be paused')
    return null
  }
  if (expectedFence?.revokeReview) await (await import('../coding-workspace/review-sessions'))
    .fenceReviewSessions(client, { runIds: [runId] }, 'machine_changed')
  else if ((run?.status === 'succeeded' || run?.status === 'failed') && !run.stopRequestedAt && run.stopReason !== 'device_lost'
    && run.report?.safePoint?.session === 'exited') {
    const held = (await client.query<{ until: Date | null }>(THREAD_MACHINE_SQL.activeReviewHold,
      [runId, actor.userId, actor.workspaceId, machine.sandboxId, machine.epoch, machine.operationId])).rows[0]?.until
    if (held) return { reviewHeldUntil: held.getTime() }
  }
  // A status alone is not a safe point. A live claim or bootstrap remains
  // responsible for commands and checkpoint upload until it acknowledges end.
  const now = Date.now()
  const terminal = isTerminalRunStatus(run?.status)
  const quotaWait = run?.status === 'paused' && run.pauseReason === 'quota_exhausted' && run.report?.safePoint?.session === 'exited' &&
    !isTimestampLive(run.leaseExpiresAt, now)
  const stopExpired = expectedFence?.suspendAfterStop === true && Boolean(run?.stopRequestedAt) && timestampMs(run.stopRequestedAt) + 30_000 <= now
  if ((!terminal && !quotaWait && !stopExpired && (run?.status !== 'queued' || isTimestampLive(run.leaseExpiresAt, now))) ||
    (!stopExpired && isTimestampLive(machine.workerLeaseUntil, now)))
    throw new ComputerError(409, 'Only an idle unclaimed thread can pause; an active run keeps its lease')
  // Forced suspension freezes the whole VM, including an unacknowledged
  // native process. A host-only terminal transition must never unfreeze it.
  const hostEndedNative = run?.stopReason === 'device_lost' && (run.startedAt != null || run.sessionId != null || run.deviceTokenId != null)
  return { ...machine, workspaceReady: run?.report?.safePoint?.session === 'exited' && run?.startedAt != null && !run?.agentDefinition?.readOnly,
    requiresNativeExit: Boolean(stopExpired || (run?.stopRequestedAt && !machine.lifecycle?.stoppedBeforeClaim) || hostEndedNative) || machine.lifecycle?.requiresNativeExit === true }
}

async function recordParkFailure(pool: Pool, runId: string, intent: ParkIntent, archiveAttemptId?: string) {
  const failures = Math.min(intent.failures + 1, 16), delay = lifecycleRetryDelayMs(failures)
  const failed = await pool.query(`UPDATE thread_machines SET lifecycle=(CASE WHEN lifecycle->>'portableWorkspaceCaptureId'=$6
    THEN lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil' ELSE lifecycle END)
    ||jsonb_build_object('phase','pause_failed','owner','run-recovery','failures',$4::int),
    "lifecycleAt"=now()+$5::double precision*interval '1 millisecond'
    WHERE "runId"=$1 AND "sandboxId"=$2 AND epoch=$3 AND state NOT IN ('ended','paused')
      AND ($6::text IS NULL OR lifecycle->>'portableWorkspaceCaptureId' IS NULL OR lifecycle->>'portableWorkspaceCaptureId'=$6)
    RETURNING "issueId","computeSeconds"`, [runId, intent.sandboxId, intent.epoch, failures, delay, archiveAttemptId ?? null])
    // boundary-fallback: committed pause intent remains due if DB is temporarily unavailable
    .catch(() => undefined)
  if (failed?.rowCount) logThreadLifecycle({ runId, issueId: failed.rows[0].issueId, ...intent }, { phase: 'pause_failed', reason: 'operation_failed', provider: 'unavailable', deadline: Date.now() + delay, computeSeconds: failed.rows[0].computeSeconds })
  armDueTimerSoon('run-recovery')
}

async function writeParkedRow(client: PoolClient, runId: string, machine: LockedParkRow, intent: ParkIntent) {
  // An already paused provider/row still needs token revocation after a lost
  // response. Both the run and machine stay locked through this commit.
  const parked = await client.query(`UPDATE thread_machines SET state='paused',"lastActiveAt"=now(),${COMPUTE_SECONDS_SQL},
    "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,
    lifecycle=lifecycle||jsonb_build_object('phase','paused','owner','run-recovery','failures',0,'pausedAt',COALESCE(lifecycle->'pausedAt',to_jsonb(floor(extract(epoch FROM clock_timestamp())*1000)::bigint)))
      ||CASE WHEN $4::boolean THEN '{"requiresNativeExit":true}'::jsonb ELSE '{}'::jsonb END,
    "lifecycleAt"=COALESCE(to_timestamp((${jsonbSafeDoubleSql('lifecycle', 'pausedAt')})/1000),now())+interval '7 days'
    WHERE "runId"=$1 AND "sandboxId"=$2 AND epoch=$3 AND state<>'ended' RETURNING "computeSeconds","lifecycleAt"`, [runId, intent.sandboxId, intent.epoch, machine.requiresNativeExit])
  if (parked.rowCount) taskActivityChanged(client, runId)
  await revokeDeviceTokens(client, machine.deviceId)
  await runChanged(client, runId)
  armDueTimerAfterCommit(client, 'run-recovery')
  return () => {
    if (parked.rowCount) logThreadLifecycle({ runId, issueId: machine.issueId, ...intent }, { phase: 'paused', provider: 'pause_ack', deadline: new Date(parked.rows[0].lifecycleAt).getTime(), computeSeconds: parked.rows[0].computeSeconds })
  }
}

const isReviewHold = (state: LockedParkState): state is { reviewHeldUntil: number } =>
  Boolean(state && 'reviewHeldUntil' in state && state.reviewHeldUntil !== undefined)

const markPauseRequested = async (client: PoolClient, runId: string, epoch: number, requiresNativeExit: boolean) => {
  await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('phase','pause_requested','owner','run-recovery')
      ||CASE WHEN $3::boolean THEN '{"requiresNativeExit":true}'::jsonb ELSE '{}'::jsonb END,
    "lifecycleAt"=now()+interval '30 seconds' WHERE "runId"=$1 AND epoch=$2`, [runId, epoch, requiresNativeExit])
  armDueTimerAfterCommit(client, 'run-recovery')
}

/**
 * A finished run of an open task keeps its sandbox for the task's next run:
 * paused, which E2B neither bills nor expires (docs.e2b.dev/faq/calculate-sandbox-price:
 * "Paused and killed sandboxes are not billed."; docs.e2b.dev/sandbox/persistence:
 * "A paused sandbox is kept indefinitely."). Its worker's tokens are revoked;
 * a resume mints new ones. A refused pause (503, the sandbox keeps running)
 * throws, and the lifecycle tries again on its next tick.
 */
export async function parkThreadMachine(
  pool: Pool,
  actor: Actor,
  runId: string,
  pause: (sandboxId: string) => Promise<unknown> = sandboxId => withE2BErrors(actor.userId, false, async () => Sandbox.pause(sandboxId, { ...await e2bSandboxOptions(actor.userId, sandboxId), requestTimeoutMs: 15_000 })),
  // Connecting solely to fetch logs can resume an already paused machine.
  // Keep the uploaded run/checkpoint evidence and any previously saved tail.
  readTail: (sandboxId: string) => Promise<string | null> = async () => null,
  existing?: PoolClient,
  expectedFence?: ThreadMachineFence,
): Promise<ParkThreadMachineResult> {
  if (existing) {
    const state = await lockMachineForPark(existing, actor, runId, expectedFence)
    if (!state) return undefined
    if (isReviewHold(state)) return state
    const intent: ParkIntent = { sandboxId: state.sandboxId, epoch: state.epoch, failures: Number(state.lifecycle?.failures) || 0 }
    // A previous attempt may have created the snapshot before its response was
    // lost. Reconcile even on an already paused row, without connecting.
    if (state.snapshotId !== hostedSnapshot && threadSnapshotsEnabled() && state.snapshotState === 'creating' && !state.requiresNativeExit)
      await withDatabaseClient(existing, () => reconcileCreatingSnapshot(existing, actor, runId, state))
    if (state.state !== 'paused') {
      await markPauseRequested(existing, runId, intent.epoch, state.requiresNativeExit)
      await pauseBoundMachine(existing, actor, runId, state, pause, readTail, true)
    }
    const reportPause = await writeParkedRow(existing, runId, state, intent)
    // boundary-fallback: fixtures without commit observation do not emit a success receipt
    try { afterDatabaseCommit(existing, `thread-machine-park:${runId}`, reportPause) } catch { /* noop */ }
    return undefined
  }

  let archiveAttemptId: string | undefined
  let intent: ParkIntent | undefined
  try {
    const phase1 = await writeTransaction(pool, async client => {
      const state = await lockMachineForPark(client, actor, runId, expectedFence)
      if (!state) return { done: true as const, value: undefined }
      if (isReviewHold(state)) return { done: true as const, value: state }
      intent = { sandboxId: state.sandboxId, epoch: state.epoch, failures: Number(state.lifecycle?.failures) || 0 }
      // A previous attempt may have created the snapshot before its response was
      // lost. Reconcile even on an already paused row, without connecting.
      if (state.snapshotId !== hostedSnapshot && threadSnapshotsEnabled() && state.snapshotState === 'creating' && !state.requiresNativeExit)
        await withDatabaseClient(client, () => reconcileCreatingSnapshot(client, actor, runId, state))
      if (state.state === 'paused') {
        const reportPause = await writeParkedRow(client, runId, state, intent)
        return { done: true as const, value: undefined, reportPause }
      }
      await markPauseRequested(client, runId, intent.epoch, state.requiresNativeExit)
      let reservation: { scope: TaskWorkspaceArchiveScope; attemptId: string } | null
      try { reservation = await reservePortableArchive(client, actor, runId, state) }
      catch (error) {
        if (error instanceof ComputerError && error.message === 'Task workspace archive is being saved') intent = undefined
        throw error
      }
      archiveAttemptId = reservation?.attemptId
      // The image must never capture a live worker credential. Revoke this
      // stage's token before the snapshot exists; a resumed machine mints a
      // new one during registration. The parked write repeats it idempotently.
      await revokeDeviceTokens(client, state.deviceId)
      // Commit the intent before provider I/O, then recheck the same owner.
      // A crash after E2B pauses is reconciled by the durable timer.
      return { done: false as const, machine: state, reservation }
    })
    if (phase1.done) {
      phase1.reportPause?.()
      return phase1.value
    }
    const activeIntent = intent!
    logThreadLifecycle({ runId, issueId: phase1.machine.issueId, ...activeIntent }, { phase: 'pause_requested', provider: 'not_observed', deadline: Date.now() + 30_000, computeSeconds: phase1.machine.computeSeconds })

    let publishedOperationId: string | undefined
    if (phase1.reservation) {
      const { machine, reservation } = phase1
      const fence = { runId, epoch: machine.epoch, operationId: machine.operationId, sandboxId: machine.sandboxId }
      const mask = await secretMaskerFor({ ownerId: actor.userId, workspaceId: actor.workspaceId })
      const archive = await capturePortableArchive(pool, actor, runId, machine, reservation.scope, mask)
      const published = await writeTransaction(pool, async client => {
        const state = await lockMachineForPark(client, actor, runId, expectedFence, { epoch: activeIntent.epoch, sandboxId: activeIntent.sandboxId })
        if (!state) return { done: true as const, value: undefined }
        if (isReviewHold(state)) return { done: true as const, value: state }
        if (!state.workspaceReady || state.operationId !== fence.operationId ||
          state.lifecycle?.portableWorkspaceCaptureId !== archiveAttemptId ||
          !await publishTaskWorkspaceArchive(client, reservation.scope, fence, archive))
          throw new ComputerError(409, 'Portable task workspace changed before it could be saved')
        await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil')
            ||jsonb_build_object('portableWorkspaceCapture','ready','portableWorkspaceSourceEpoch',$2::int,'portableWorkspaceSourceOperationId',$3::text)
          WHERE "runId"=$1 AND epoch=$2 AND "operationId"=$3`, [runId, fence.epoch, fence.operationId])
        // Publish the verified source before the pause request. The source
        // remains durable even if E2B loses the pause response.
        return { done: false as const }
      })
      if (published.done) return published.value
      publishedOperationId = fence.operationId
    }

    const finalized = await writeTransaction(pool, async client => {
      const state = await lockMachineForPark(client, actor, runId, expectedFence, {
        epoch: activeIntent.epoch,
        sandboxId: activeIntent.sandboxId,
        ...(publishedOperationId ? { operationId: publishedOperationId } : {}),
      })
      if (!state) return { value: undefined }
      if (isReviewHold(state)) return { value: state }
      if (state.state !== 'paused') await pauseBoundMachine(client, actor, runId, state, pause, readTail, false)
      const reportPause = await writeParkedRow(client, runId, state, activeIntent)
      return { value: undefined, reportPause }
    })
    finalized.reportPause?.()
    return finalized.value
  } catch (error) {
    if (intent) await recordParkFailure(pool, runId, intent, archiveAttemptId)
    throw error
  }
}
