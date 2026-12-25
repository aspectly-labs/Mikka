import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { agentRuns, issues } from '../db/schema'
import { runChanged } from '../live/panels'
import { runListChanged } from '../live/lists'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { jsonbSafeDoubleSql } from '../primitives/jsonb-predicates'
import { ComputerError } from '@/lib/computer/store'
import { threadMachineTemplateKind, type CloudTemplateKind } from '@/lib/cloud-template-models'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { admittedTaskCompute, taskMachineContinuationSource } from './task-compute-provider'
import { settleE2BAwakeInterval } from './e2b-compute-billing'
import { logThreadLifecycle } from './thread-lifecycle-log'
import { hostedSnapshot } from './sponsored-task'
import type { Actor } from './subagents'
import {
  isTerminalRunStatus, isTimestampLive, type InstantValue,
  type ThreadMachineActionResult, type ThreadMachineRecord,
} from './machine-types'
import {
  releaseOwnedCloudflareTaskMachine,
  RetainedTaskMachineUnavailable,
  sandboxGone,
  threadDesktop,
  threadMachineProvider,
  type ThreadMachineFence,
  type ThreadMachineSql,
} from './thread-machine-shared'
import { releaseEndedThreadSnapshot } from './thread-machine-snapshots'
import { parkThreadMachineImpl } from './thread-machine-park'

/**
 * A queued run whose stop was requested while it has a machine binding (stopOwnedRun leaves
 * those to the machine lifecycle) ends here instead of provisioning. The caller is inside
 * BEGIN and holds the agent_runs row lock. Same writes as the 'end' action: run 'stopped',
 * machine 'ended' (sandboxId kept so a failed kill stays retryable; a lease another worker
 * still holds keeps workerLeaseUntil so that worker cleans up its own sandbox). Commits and
 * returns the sandbox to kill, if any.
 */
export async function endStopRequestedRun(client: PoolClient, actor: Actor, runId: string, queries: Pick<ThreadMachineSql, 'stopQueuedRun'>, confirmedKilledSandboxId?: string) {
  const m = (await client.query('SELECT "sandboxId","deviceId","workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
  const pending = Boolean(m && !m.sandboxId && (m.workerLeaseId || m.workerLeaseUntil))
  const stopped = await client.query(queries.stopQueuedRun, [runId, actor.userId])
  if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
  if (m) await client.query(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
    "workerLeaseId"=NULL,"workerLeaseUntil"=CASE WHEN $2 THEN COALESCE("workerLeaseUntil",now()) ELSE NULL END,
    "lifecycleAt"=CASE WHEN "sandboxId"=$3 OR ("sandboxId" IS NULL AND NOT $2) THEN NULL ELSE now() END,
    lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase',CASE WHEN "sandboxId"=$3 OR ("sandboxId" IS NULL AND NOT $2) THEN 'retired' ELSE 'retire_requested' END,'owner','run-recovery'),
    "sandboxId"=CASE WHEN "sandboxId"=$3 THEN NULL ELSE "sandboxId" END WHERE "runId"=$1`, [runId, pending, confirmedKilledSandboxId ?? null])
  if (m && (m.sandboxId || pending)) {
    await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [m.deviceId])
    await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=$1 AND "ownerId"=$2 AND kind=\'cloud\'', [m.deviceId, actor.userId])
  }
  if (m?.sandboxId && m.sandboxId === confirmedKilledSandboxId) taskActivityChanged(client, runId)
  armDueTimerAfterCommit(client, 'run-recovery')
  await client.query('COMMIT')
  return (m?.sandboxId as string | null) ?? null
}

type QueuedStopCandidateRun = {
  id: string; workspaceId: string | null; status: string; stopRequestedAt: InstantValue
  startedAt: InstantValue; sessionId: string | null; deviceTokenId: string | null; leaseExpiresAt: InstantValue
  questionContinuation: unknown; runtimeBotId: string; issueId: string | null; deviceId: string | null; deviceRepoId: string | null
}

/** Shared by explicit Stop and a queued wake that observes Stop before any
 * provider work. A never-claimed continuation may still own its task's native
 * history, so checking only the current run's status is not enough to kill. */
export async function canAcknowledgeQueuedThreadStop(client: PoolClient, actor: Actor, run: QueuedStopCandidateRun, machine: ThreadMachineRecord | undefined, queries: Pick<ThreadMachineSql, 'nativeHistoryCheck'>) {
  if (run.workspaceId !== actor.workspaceId || run.status !== 'queued' || !run.stopRequestedAt || run.startedAt != null || run.sessionId != null ||
    run.deviceTokenId != null || run.leaseExpiresAt != null || run.questionContinuation != null) return false
  const legacyMachine = machine?.issueId === null
  if (machine && (machine.runId !== run.id || machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
    machine.state === 'ended' || machine.botId !== run.runtimeBotId || (!legacyMachine && machine.issueId !== run.issueId) ||
    machine.workerLeaseId || isTimestampLive(machine.workerLeaseUntil) ||
    machine.lifecycle?.requiresNativeExit === true)) return false
  if (machine && legacyMachine) {
    // The task-machine migration added a nullable column without backfilling
    // old machines. A verified never-claimed binding may still be stopped;
    // this does not assign a Task or authorize a wake, adoption or credential.
    if (!machine.deviceId || !machine.repoId || machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId) return false
    const target = await client.query(`SELECT 1 FROM devices d
      JOIN device_repos repo ON repo."deviceId"=d.id AND repo."userId"=d."ownerId"
      WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND repo.id=$3 FOR SHARE OF d,repo`,
    [machine.deviceId, actor.userId, machine.repoId])
    if (!target.rowCount) return false
  }
  const native = await client.query(queries.nativeHistoryCheck, [run.id, actor.userId, run.issueId, machine?.deviceId ?? null, legacyMachine])
  return native.rowCount === 0
}

/** A rejected first claim may leave no daemon journal or lifecycle to acknowledge
 * Stop. This host path handles only a bound, never-claimed run without native
 * continuity. Its frozen Profile and retry lineage are not proof of a claim.
 * Keep the original queued binding on an uncertain kill, so ordinary Stop can
 * retry; only a confirmed kill (including provider not-found) commits the end. */
export async function acknowledgeQueuedThreadStopImpl(
  pool: Pool,
  actor: Actor,
  runId: string,
  queries: Pick<ThreadMachineSql, 'queuedStopCandidate' | 'lockQueuedStopRun' | 'nativeHistoryCheck' | 'stopQueuedRun'>,
  provider: Pick<typeof threadMachineProvider, 'kill' | 'prepareKill'> = threadMachineProvider,
): Promise<boolean> {
  // This read releases its pool client before credential preparation. It is
  // only a preflight: every authority/native check is repeated under locks.
  const candidate = await pool.query(queries.queuedStopCandidate, [runId, actor.userId, actor.workspaceId])
  if (!candidate.rowCount) return false
  const sponsored = candidate.rows[0]?.snapshotId === hostedSnapshot
  const kill = sponsored ? undefined : provider.prepareKill ? await provider.prepareKill(actor.userId, candidate.rows[0].sandboxId) : (sandboxId: string) => provider.kill(sandboxId, actor.userId)
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    const run = (await client.query(queries.lockQueuedStopRun, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!run) { await client.query('ROLLBACK'); return false }
    const machine = (await client.query(`SELECT * FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`, [runId, actor.userId, actor.workspaceId])).rows[0]
    // A native claim is authoritative even if a stale status says queued.
    // An adopted machine may retain the same task's native history without
    // retryOf/continuesRunId. Protect actual history on this task/device; a
    // frozen Profile or lineage id without a claim is not such history.
    if (!machine?.sandboxId || !await canAcknowledgeQueuedThreadStop(client, actor, run, machine, queries)) {
      await client.query('ROLLBACK'); return false
    }
    // The persisted stop blocks claims; these same run/machine locks fence
    // adoption and provisioning. No nested transaction or Run write is used.
    if (machine.snapshotId === hostedSnapshot && sponsored) await releaseOwnedCloudflareTaskMachine(client, actor, runId, machine.operationId)
    else if (machine.snapshotId !== hostedSnapshot && kill) {
      await kill(machine.sandboxId)
      await settleE2BAwakeInterval(actor.userId, machine.sandboxId, undefined, client)
    }
    else { await client.query('ROLLBACK'); return false }
    await endStopRequestedRun(client, actor, runId, queries, machine.sandboxId)
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  await afterRunEnded(actor.userId, runId)
  return true
}

/** An already admitted next run gets a short transfer window.
 * The daemon must have closed the native session first; a status string alone
 * never authorizes moving a still executing VM. */
async function retainThreadMachineForHandoffLocked(client: PoolClient, actor: Actor, runId: string, nextRunId: string, queries: Pick<ThreadMachineSql, 'handoffPlacement'>): Promise<boolean> {
  const { rows: [run] } = await drizzle(client).execute<{ id: string; agentDefinition: typeof agentRuns.$inferSelect['agentDefinition'] }>(sql`
    SELECT r.id,r."agentDefinition" FROM ${agentRuns} r JOIN ${issues} i ON i.id=r."issueId"
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r.status IN ('succeeded','failed','stopped','cancelled')
        AND r."stopRequestedAt" IS NULL AND r.report->'safePoint'->>'session'='exited'
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
        AND i.status NOT IN ('done','canceled','duplicate') AND i.content->'attrs'->'mikka'->>'deletedAt' IS NULL
        AND EXISTS (SELECT 1 FROM ${agentRuns} n JOIN computer_run_bindings b ON b."runId"=n.id
          WHERE n.id=${nextRunId} AND n."userId"=r."userId" AND n."issueId"=r."issueId" AND n.status='queued'
            AND ${taskMachineContinuationSource(sql`n."continuesRunId"`, sql`n.thread_id`)}
            AND n."stopRequestedAt" IS NULL AND (n."leaseExpiresAt" IS NULL OR n."leaseExpiresAt"<=now())
            AND b."ownerId"=r."userId" AND b."workspaceId"=${actor.workspaceId})
      FOR UPDATE OF r`)
  if (!run) return false
  const { rows: [machine] } = await client.query(`SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
    AND "snapshotId"<>'cloudflare-task-v1' AND state='running' AND "sandboxId" IS NOT NULL AND ("workerLeaseUntil" IS NULL OR "workerLeaseUntil"<=now())
    AND COALESCE(lifecycle->>'phase','') IN ('','created','resumed','active','handoff')
    AND COALESCE(${jsonbSafeDoubleSql('lifecycle', 'reconcileUntil')},0)<=extract(epoch FROM clock_timestamp())*1000
    AND (lifecycle->>'phase' IS DISTINCT FROM 'handoff' OR lifecycle->>'handoffRunId'=$4::text)
    FOR UPDATE`, [runId, actor.userId, actor.workspaceId, nextRunId])
  if (!machine) return false
  const reviews = await client.query('SELECT 1 FROM coding_review_sessions WHERE "runId"=$1 LIMIT 1', [runId])
  if (reviews.rowCount) {
    await (await import('../coding-workspace/review-sessions')).fenceReviewSessions(client, { runIds: [runId] }, 'machine_changed')
    return false
  }
  const { rows: [placement] } = await client.query(queries.handoffPlacement, [nextRunId, actor.userId, machine.repoId])
  const nextKind = placement?.targetRemote ? placement.harness === 'claude_code' ? 'claude' : placement.harness === 'codex' ? 'codex' : null : 'desktop'
  const targetCompute = admittedTaskCompute(placement?.agentDefinition)
  const sourceCompute = admittedTaskCompute(run.agentDefinition)
  if (!placement || placement.threadRelation === 'fork' || placement.threadRelation === 'side' ||
    targetCompute?.provider !== 'e2b' || placement.sourcePath !== placement.targetPath || placement.sourceRemote !== placement.targetRemote || threadMachineTemplateKind(machine) !== nextKind ||
    (targetCompute.sku && sourceCompute?.sku && targetCompute.sku.size !== sourceCompute.sku.size) ||
    (placement.agentDefinition?.taskCompute?.requireVerifiedHardware === true && run.agentDefinition?.taskCompute?.requireVerifiedHardware !== true)) {
    return false
  }
  await client.query(`UPDATE thread_machines SET epoch=epoch+CASE WHEN lifecycle->>'handoffRunId'=$2 THEN 0 ELSE 1 END,
    lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','handoff','owner','run-recovery','handoffRunId',$2::text,'handoffUntil',floor(extract(epoch FROM (clock_timestamp()+interval '45 seconds'))*1000)::bigint),
    "lifecycleAt"=now()+interval '45 seconds' WHERE "runId"=$1`, [runId, nextRunId])
  await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [machine.deviceId])
  await runChanged(client, runId)
  armDueTimerAfterCommit(client, 'run-recovery')
  return true
}

export async function retainThreadMachineForHandoffImpl(pool: Pool, actor: Actor, runId: string, nextRunId: string, queries: Pick<ThreadMachineSql, 'handoffPlacement'>, existing?: PoolClient): Promise<boolean> {
  const client = existing ?? await connectForCommitEffects(pool)
  try {
    if (!existing) await client.query('BEGIN')
    const retained = await retainThreadMachineForHandoffLocked(client, actor, runId, nextRunId, queries)
    if (!existing) await client.query('COMMIT')
    return retained
  } catch (error) { if (!existing) await client.query('ROLLBACK'); throw error } finally { if (!existing) client.release() }
}

/**
 * One task, one sandbox (Alex, 2026-11-01). A new run of a task takes over the task's
 * own paused sandbox: same owner, workspace, task and repository, and the run
 * that left it has ended. Caller holds BEGIN and the new run's lock.
 */
export async function adoptTaskMachine(
  client: PoolClient,
  actor: Actor,
  runId: string,
  run: { issueId: string; runtimeBotId: string; repoPath: string; remoteUrl: string | null; thread_id: string | null; continuesRunId: string | null },
  templateKind: CloudTemplateKind,
  queries: Pick<ThreadMachineSql, 'adoptBusyCheck' | 'handoffPlacement' | 'unconfirmedNativeExitSql'>,
) {
  const sameThread = taskMachineContinuationSource(sql`${run.continuesRunId}`, sql`${run.thread_id}`)
  const db = drizzle(client)
  const pendingReview = await client.query(`SELECT 1 FROM coding_review_sessions s
    WHERE s."taskId"=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3 AND s."runId"<>$4 LIMIT 1`,
  [run.issueId, actor.userId, actor.workspaceId, runId])
  if (pendingReview.rowCount) throw new RetainedTaskMachineUnavailable()
  const { rows: [running] } = await db.execute<{ runId: string }>(sql`SELECT m."runId" FROM thread_machines m
    JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
    WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."issueId"=${run.issueId} AND m."runId"<>${runId} AND ${sameThread}
      AND m.state='running' AND m."sandboxId" IS NOT NULL
    ORDER BY m."lastActiveAt" DESC LIMIT 1`)
  if (running) await retainThreadMachineForHandoffLocked(client, actor, running.runId, runId, queries)
  const { rows: [previous] } = await db.execute<{
    runId: string; state: 'paused' | 'running'; epoch: number; snapshotId: string; templateKind: string | null
    sandboxId: string; deviceId: string; repoId: string; filesystemSnapshotId: string | null
    snapshotOperationId: string | null; snapshotTakenAt: Date | null; snapshotState: string
  }>(sql`SELECT m.* FROM thread_machines m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
    WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."issueId"=${run.issueId} AND m."runId"<>${runId} AND ${sameThread}
      AND (m.state='paused' OR (m.state='running' AND m.lifecycle->>'phase'='handoff' AND m.lifecycle->>'handoffRunId'=${runId}::text
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
        AND COALESCE(${sql.raw(jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil'))},0)<=extract(epoch FROM clock_timestamp())*1000))
      AND NOT (m.lifecycle ? 'portableWorkspaceRestorePending')
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now()) AND m."sandboxId" IS NOT NULL AND m."deviceId" IS NOT NULL
      AND r.status IN ('succeeded','failed','stopped','cancelled')
      AND NOT ${sql.raw(queries.unconfirmedNativeExitSql)}
      AND repo."repoPath"=${run.repoPath} AND repo."remoteUrl" IS NOT DISTINCT FROM ${run.remoteUrl}
      AND (${templateKind}::text IS NULL OR m."templateKind"=${templateKind} OR (m."templateKind" IS NULL AND m."snapshotId"=${templateKind}))
    ORDER BY m."lastActiveAt" DESC LIMIT 1 FOR UPDATE OF m`)
  if (!previous) {
    const busy = await client.query(queries.adoptBusyCheck, [actor.userId, actor.workspaceId, run.issueId, runId, run.repoPath, run.remoteUrl, templateKind])
    if (busy.rowCount) throw new ComputerError(409, 'Task runtime maintenance in progress')
    return null
  }
  const { rows: [transfer] } = await client.query<{ transferredAt: string }>(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"sandboxId"=NULL,"lifecycleAt"=NULL,
    "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
    lifecycle=lifecycle||jsonb_build_object('phase','transferred','transferredAt',GREATEST(clock_timestamp(),"runningSince"))
    WHERE "runId"=$1 RETURNING lifecycle->>'transferredAt' AS "transferredAt"`, [previous.runId])
  taskActivityChanged(client, previous.runId)
  taskActivityChanged(client, runId)
  // A snapshot whose create response was lost is named after the previous run
  // and cannot be reconciled by this row. Transfer only a settled reference.
  const snapshot = previous.snapshotState === 'creating'
    ? { state: 'none', operationId: null, takenAt: null }
    : { state: previous.snapshotState, operationId: previous.snapshotOperationId, takenAt: previous.snapshotTakenAt }
  return (await client.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","snapshotId","operationId",state,"sandboxId","deviceId","repoId","templateKind",epoch,"runningSince","filesystemSnapshotId","snapshotOperationId","snapshotTakenAt","snapshotState")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$12,$8,$9,$10,$11,$13,CASE WHEN $12='running' THEN $14::timestamptz ELSE NULL END,$15,$16,$17,$18)
    ON CONFLICT ("runId") DO UPDATE SET "issueId"=EXCLUDED."issueId","snapshotId"=EXCLUDED."snapshotId","templateKind"=EXCLUDED."templateKind",state=EXCLUDED.state,"sandboxId"=EXCLUDED."sandboxId","deviceId"=EXCLUDED."deviceId","repoId"=EXCLUDED."repoId",epoch=EXCLUDED.epoch,"runningSince"=EXCLUDED."runningSince","filesystemSnapshotId"=EXCLUDED."filesystemSnapshotId","snapshotOperationId"=EXCLUDED."snapshotOperationId","snapshotTakenAt"=EXCLUDED."snapshotTakenAt","snapshotState"=EXCLUDED."snapshotState","lifecycleAt"=now(),lifecycle='{}'::jsonb
    RETURNING *`, [runId, actor.workspaceId, actor.userId, run.runtimeBotId, run.issueId, previous.snapshotId, randomUUID(), previous.sandboxId, previous.deviceId, previous.repoId, threadMachineTemplateKind(previous), previous.state, previous.epoch + 1, transfer.transferredAt, previous.filesystemSnapshotId, snapshot.operationId, snapshot.takenAt, snapshot.state])).rows[0]
}

type EndActionQueries = Pick<ThreadMachineSql, 'lockEndIssue' | 'lockEndRun' | 'endCheckpoint' | 'endStopRun'>

async function commitEndThreadMachine(pool: Pool, actor: Actor, runId: string, machine: ThreadMachineRecord, expectedFence: ThreadMachineFence | undefined, queries: EndActionQueries) {
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    // Task edits lock the task before their runs. Keep that order while
    // validating automatic retirement, so reopening cannot race a kill.
    const issue = expectedFence?.requireClosedTask && machine.issueId
      ? (await client.query(queries.lockEndIssue, [machine.issueId])).rows[0]
      : undefined
    const lockedRun = (await client.query(queries.lockEndRun, [runId, actor.userId])).rows[0]
    const locked = (await client.query<ThreadMachineRecord>('SELECT "sandboxId","deviceId","operationId","snapshotId","workerLeaseId","workerLeaseUntil",epoch,state,"filesystemSnapshotId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!locked) throw new ComputerError(404, 'Thread unavailable')
    if (expectedFence && (locked.epoch !== expectedFence.epoch || locked.sandboxId !== expectedFence.sandboxId)) {
      await client.query('COMMIT'); return { early: { runId, state: locked.state } as ThreadMachineActionResult }
    }
    if (expectedFence?.requireClosedTask && (!machine.issueId || (issue && !['done', 'canceled', 'duplicate'].includes(issue.status) && !issue.content?.attrs?.mikka?.deletedAt))) {
      await client.query('COMMIT'); return { early: { runId, state: locked.state } as ThreadMachineActionResult }
    }
    if (expectedFence?.requireArchived) {
      const proof = lockedRun?.report?.safePoint
      const checkpoint = (await client.query(queries.endCheckpoint, [runId, actor.userId])).rows[0]
      const checkpointAt = typeof proof?.checkpointTakenAt === 'string' ? new Date(proof.checkpointTakenAt).getTime() : NaN
      const observedAt = typeof proof?.observedAt === 'string' ? new Date(proof.observedAt).getTime() : NaN
      if (!isTerminalRunStatus(lockedRun?.status) || proof?.session !== 'exited' || proof.checkpoint !== 'ready' ||
        !checkpoint || checkpoint.unavailableReason || !Number.isFinite(checkpointAt) || !Number.isFinite(observedAt) ||
        checkpointAt !== new Date(checkpoint.takenAt).getTime() || observedAt < checkpointAt || observedAt > Date.now()) {
        await client.query('COMMIT'); return { early: { runId, state: locked.state } as ThreadMachineActionResult }
      }
    }
    const creationPending = !locked.sandboxId && Boolean(locked.workerLeaseId || locked.workerLeaseUntil)
    const stopped = await client.query(queries.endStopRun, [runId, actor.userId])
    if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
    await client.query(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),
      "runningSince"=NULL,"workerLeaseId"=NULL,"workerLeaseUntil"=CASE WHEN $2 THEN COALESCE("workerLeaseUntil",now()) ELSE NULL END,
      "lifecycleAt"=CASE WHEN "sandboxId" IS NOT NULL OR $2 THEN now()+interval '30 seconds' ELSE NULL END,
      lifecycle=lifecycle||jsonb_build_object('phase','retire_requested','owner','run-recovery') WHERE "runId"=$1`, [runId, creationPending])
    // An adopted old row has given up its sandbox; its historical device ID
    // belongs to the new stage now. Only the machine still owning a sandbox
    // (or an in-flight creation) can revoke/retire that device.
    if (locked.sandboxId || creationPending) {
      await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [locked.deviceId])
      await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=$1 AND "ownerId"=$2 AND kind=\'cloud\'', [locked.deviceId, actor.userId])
    }
    armDueTimerAfterCommit(client, 'run-recovery')
    await runChanged(client, runId)
    await client.query('COMMIT')
    return { sandboxId: locked.sandboxId, filesystemSnapshotId: locked.filesystemSnapshotId, epoch: locked.epoch,
      hosted: locked.snapshotId === hostedSnapshot, operationId: locked.operationId, creationPending }
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

async function retireEndedThreadMachine(pool: Pool, actor: Actor, runId: string, machine: ThreadMachineRecord, expectedFence: ThreadMachineFence | undefined, queries: EndActionQueries): Promise<ThreadMachineActionResult> {
  const committed = await commitEndThreadMachine(pool, actor, runId, machine, expectedFence, queries)
  if ('early' in committed && committed.early) return committed.early
  const { sandboxId, filesystemSnapshotId, epoch, hosted, operationId, creationPending } = committed
  // This is a terminal write outside the daemon completion path: finalize a
  // bound Factory task after commit. Flag-gated, idempotent, never throws.
  await afterRunEnded(actor.userId, runId)
  if (creationPending && !hosted) throw new ComputerError(409, 'Thread creation cleanup pending')
  // Run end has fenced new captures. Preserve existing recordings before
  // destroying the dedicated filesystem that still holds their bytes.
  const { screenCaptures } = await import('@/lib/captures/screen')
  if (!hosted) await screenCaptures.stopRunRecordings([runId])
  try {
    if (hosted && operationId && (sandboxId || creationPending)) await releaseOwnedCloudflareTaskMachine(pool, actor, runId, operationId)
    else if (!hosted && sandboxId) {
      await threadMachineProvider.kill(sandboxId, actor.userId).catch(error => { if (!sandboxGone(error)) throw error })
      await settleE2BAwakeInterval(actor.userId, sandboxId)
    }
    const retired = await pool.query(`UPDATE thread_machines SET "sandboxId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=NULL,
      lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','retired','owner','run-recovery','failures',0)
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND state='ended'
        AND "sandboxId" IS NOT DISTINCT FROM $5::text RETURNING "computeSeconds"`, [runId, actor.userId, actor.workspaceId, epoch, sandboxId])
    if (retired.rowCount) {
      taskActivityChanged(pool, runId)
      logThreadLifecycle({ runId, issueId: machine.issueId, sandboxId, epoch }, { phase: 'retired', provider: sandboxId ? 'kill_ack' : 'not_observed', deadline: null, computeSeconds: retired.rows[0].computeSeconds })
      // The VM is gone; a task-owned snapshot has no remaining reader once the task is closed or the run is ended.
      if (filesystemSnapshotId) await releaseEndedThreadSnapshot(pool, actor, runId, filesystemSnapshotId)
    }
  } catch (error) {
    // boundary-fallback: preserve primary retirement error if backoff write fails; committed retirement intent remains due
    await pool.query(`UPDATE thread_machines SET "lifecycleAt"=now()+interval '30 seconds',
      lifecycle=lifecycle||jsonb_build_object('phase','retire_failed','owner','run-recovery')
      WHERE "runId"=$1 AND "sandboxId" IS NOT DISTINCT FROM $2::text AND epoch=$3 AND state='ended'`, [runId, sandboxId, epoch])
      .catch(() => {})
    armDueTimerSoon('run-recovery')
    throw error
  }
  return { runId, state: 'ended' }
}

export async function threadMachineActionImpl(
  pool: Pool,
  actor: Actor,
  runId: string,
  action: 'pause' | 'resume' | 'end' | 'refresh_runtime',
  queries: EndActionQueries & Pick<ThreadMachineSql, 'lockParkRun' | 'activeReviewHold'>,
  ensureFn: (pool: Pool, actor: Actor, runId: string, provider?: typeof threadMachineProvider, desktop?: typeof threadDesktop, refreshRuntime?: boolean) => Promise<ThreadMachineActionResult>,
  expectedFence?: ThreadMachineFence,
): Promise<ThreadMachineActionResult> {
  const machine = (await pool.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [runId, actor.userId, actor.workspaceId])).rows[0]
  if (!machine || (machine.state === 'ended' && action !== 'end')) throw new ComputerError(404, 'Thread unavailable')
  if (action === 'refresh_runtime') return ensureFn(pool, actor, runId, threadMachineProvider, threadDesktop, true)
  if (action === 'end') return retireEndedThreadMachine(pool, actor, runId, machine, expectedFence, queries)
  if (action === 'resume') return ensureFn(pool, actor, runId)
  if (!machine.sandboxId) throw new ComputerError(409, 'Thread machine has not started')
  await parkThreadMachineImpl(pool, actor, runId, queries, undefined, undefined, undefined, { ...expectedFence,
    epoch: expectedFence?.epoch ?? machine.epoch, sandboxId: expectedFence?.sandboxId ?? machine.sandboxId, revokeReview: true })
  return { runId, state: 'paused' }
}
