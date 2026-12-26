import 'server-only'
import { deviceSessionOpenSql } from '../device-presence'
import type { ThreadLifecycleRow } from './thread-lifecycle-decision'
import type { ThreadMachineStartMode } from './thread-machine-provision'
import type { Pool, PoolClient } from 'pg'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { runChanged } from '../live/panels'
import { runListChanged } from '../live/lists'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { ComputerError } from '@/lib/computer/store'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { standaloneRunBinding, standaloneRunBound } from '../tenant-data/thread-bindings'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { settleE2BAwakeInterval } from './e2b-compute-billing'
import { logThreadLifecycle } from './thread-lifecycle-log'
import { hostedSnapshot } from './sponsored-task'
import type { Actor } from './subagents'
import { isTerminalRunStatus, isTimestampLive, type ThreadLifecycleStopCause, type InstantValue, type ThreadMachineActionResult, type ThreadMachineRecord } from './machine-types'
import { COMPUTE_SECONDS_SQL, releaseOwnedCloudflareTaskMachine, revokeDeviceTokens, sandboxGone, THREAD_MACHINE_SQL, threadMachineProvider, type ThreadMachineFence } from './thread-machines'
import { releaseEndedThreadSnapshot } from './thread-machine-snapshots'
import { cancelledBeforeLaunch, standaloneMachineSource, transferStandaloneMachine } from './thread-machine-handoff'

export async function requestLifecycleStop(pool: Pool, actor: Actor, row: ThreadLifecycleRow, cause: ThreadLifecycleStopCause, claimId: string, now: number): Promise<boolean> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Task closure locks issue→run→machine, as retirement does. A reopen cannot
    // cross this stop commit after the final closed-task guard has succeeded.
    if (cause === 'task_closed') await client.query(`SELECT i.id FROM issues i JOIN thread_machines m ON m."issueId"=i.id
      WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m.epoch=$4
        AND m."sandboxId" IS NOT DISTINCT FROM $5::text AND m.lifecycle->>'reconcileId'=$6 FOR SHARE OF i`,
    [row.runId, actor.userId, actor.workspaceId, row.epoch, row.sandboxId, claimId])
    // A renewed run lease or a replacement reconciliation claim must win
    // before this snapshot can request a stop.
    await client.query('SELECT id FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [row.runId, actor.userId])
    await client.query(`SELECT "runId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`,
      [row.runId, actor.userId, actor.workspaceId])
    const stopped = await client.query(`UPDATE agent_runs r SET "stopRequestedAt"=now(),"updatedAt"=now()
      FROM thread_machines m LEFT JOIN issues i ON i.id=m."issueId"
      WHERE r.id=$1 AND r."userId"=$2 AND m."runId"=r.id AND m."ownerId"=$2 AND m."workspaceId"=$3
        AND m.epoch=$4 AND m."sandboxId" IS NOT DISTINCT FROM $5::text AND m.lifecycle->>'reconcileId'=$6
        AND r.status NOT IN ('succeeded','failed','stopped','cancelled') AND r."stopRequestedAt" IS NULL
        AND CASE $7::text
          WHEN 'execution_lease_lost' THEN r.status<>'queued' AND NOT (r.status='paused' AND r."pauseReason" IS NOT DISTINCT FROM 'quota_exhausted')
            AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=to_timestamp($8::double precision/1000))
          WHEN 'task_closed' THEN m."issueId" IS NOT NULL AND (i.id IS NULL OR i.status IN ('done','canceled','duplicate')
            OR i.content->'attrs'->'mikka'->>'deletedAt' IS NOT NULL)
          WHEN 'provider_paused' THEN m.state='paused' AND r.status<>'queued'
            AND NOT (r.status='paused' AND r."pauseReason" IS NOT DISTINCT FROM 'quota_exhausted')
          ELSE false END
      RETURNING r."deviceId"`, [row.runId, actor.userId, actor.workspaceId, row.epoch, row.sandboxId, claimId, cause, now])
    if (!stopped.rowCount) { await client.query('COMMIT'); return false }
    const { notifyDeviceWork, runControlChanged } = await import('@/lib/device-gateway-notify')
    await runChanged(client, row.runId)
    await runListChanged(client, row.runId)
    runControlChanged(client, { runIds: [row.runId] })
    await client.query('COMMIT')
    notifyDeviceWork(stopped.rows[0].deviceId)
    return true
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/**
 * A queued run whose stop was requested while it has a machine binding (stopOwnedRun leaves
 * those to the machine lifecycle) ends here instead of provisioning. The caller is inside
 * BEGIN and holds the agent_runs row lock. Same writes as the 'end' action: run 'stopped',
 * machine 'ended' (sandboxId kept so a failed kill stays retryable; a lease another worker
 * still holds keeps workerLeaseUntil so that worker cleans up its own sandbox). Commits and
 * returns the sandbox to kill, if any.
 */
export async function endStopRequestedRun(client: PoolClient, actor: Actor, runId: string, confirmedKilledSandboxId?: string, retain = false) {
  const m = (await client.query('SELECT "sandboxId","deviceId","workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
  const pending = Boolean(m && !m.sandboxId && (m.workerLeaseId || m.workerLeaseUntil))
  const stopped = await client.query(THREAD_MACHINE_SQL.stopQueuedRun, [runId, actor.userId])
  if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
  if (retain) {
    // No native process existed for this attempt. Keep the transferred
    // filesystem and schedule normal parking without forging a daemon exit.
    // This attempt's unpublished registration credential must not survive it,
    // while the device itself remains the Thread's retained machine.
    await client.query(`UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=now(),
      lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||'{"stoppedBeforeClaim":true}'::jsonb
      WHERE "runId"=$1`, [runId])
    if (m?.deviceId) await revokeDeviceTokens(client, m.deviceId)
    armDueTimerAfterCommit(client, 'run-recovery')
    await client.query('COMMIT')
    return null
  }
  if (m) await client.query(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),${COMPUTE_SECONDS_SQL},
    "workerLeaseId"=NULL,"workerLeaseUntil"=CASE WHEN $2 THEN COALESCE("workerLeaseUntil",now()) ELSE NULL END,
    "lifecycleAt"=CASE WHEN "sandboxId"=$3 OR ("sandboxId" IS NULL AND NOT $2) THEN NULL ELSE now() END,
    lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase',CASE WHEN "sandboxId"=$3 OR ("sandboxId" IS NULL AND NOT $2) THEN 'retired' ELSE 'retire_requested' END,'owner','run-recovery'),
    "sandboxId"=CASE WHEN "sandboxId"=$3 THEN NULL ELSE "sandboxId" END WHERE "runId"=$1`, [runId, pending, confirmedKilledSandboxId ?? null])
  if (m && (m.sandboxId || pending)) {
    await revokeDeviceTokens(client, m.deviceId)
    await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=$1 AND "ownerId"=$2 AND kind=\'cloud\'', [m.deviceId, actor.userId])
  }
  if (m?.sandboxId && m.sandboxId === confirmedKilledSandboxId) taskActivityChanged(client, runId)
  armDueTimerAfterCommit(client, 'run-recovery')
  await client.query('COMMIT')
  return (m?.sandboxId as string | null) ?? null
}

export async function admitStandaloneStart(
  client: PoolClient, actor: Actor, run: Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'startedAt' | 'sessionId' | 'deviceTokenId' | 'leaseExpiresAt'>,
  standalone: boolean, machine: ThreadMachineRecord, startMode: ThreadMachineStartMode,
) {
  const runId = run.id
  // The after-commit wake and recovery may race. Neither may re-bootstrap
  // the other's already acquired worker, even after it has registered.
  let reconnectAllocation = false
  if (typeof startMode === 'object' && !machine?.deviceId && machine?.sandboxId) {
    const allocation = new PgDialect().sqlToQuery(sql`SELECT 1 FROM ${agentRuns} r
      JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId"
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
        AND ${unboundAllocation(actor, runId)}`)
    reconnectAllocation = (await client.query(allocation.sql, allocation.params)).rowCount === 1
  }
  const eligible = startMode === 'standalonePending'
    ? machine?.state === 'starting' && machine.snapshotId === 'pending' && !machine.sandboxId &&
      !machine.deviceId && !machine.workerLeaseId && !machine.workerLeaseUntil
    : machine?.epoch === startMode.epoch && machine.sandboxId === startMode.sandboxId &&
      machine.workerLeaseId === startMode.workerLeaseId && machine.lifecycle.reconcileId === startMode.reconcileId &&
      (!machine.workerLeaseUntil || new Date(machine.workerLeaseUntil).getTime() <= Date.now()) &&
      (reconnectAllocation || (machine.deviceId && ['paused', 'error', 'running', 'starting'].includes(machine.state)))
  if (!eligible || !standalone || run.status !== 'queued' || run.startedAt || run.sessionId ||
    run.deviceTokenId || run.leaseExpiresAt || !await standaloneRunBound(client, actor.userId, actor.workspaceId, runId))
    throw new ComputerError(409, 'Thread provisioning in progress')
  if (typeof startMode === 'object' && startMode.disconnected) {
    const offline = await client.query(`SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2
      AND NOT ${deviceSessionOpenSql()} FOR SHARE`, [machine.deviceId, actor.userId])
    if (!offline.rowCount) throw new ComputerError(409, 'Thread provisioning in progress')
  }
  return reconnectAllocation
}

// A fresh allocation can fail after recording the sandbox but before binding
// the dedicated device. The run still points at its coordinator in this window.
export function unboundAllocation(actor: Actor, runId: string) {
  return sql`m."deviceId" IS NULL AND m."repoId" IS NULL AND m."sandboxId" IS NOT NULL
    AND m."issueId" IS NULL AND m."snapshotId" NOT IN ('pending',${hostedSnapshot})
    AND m."operationId" IS NOT NULL AND m."filesystemSnapshotId" IS NULL
    AND EXISTS (${standaloneRunBinding(actor.userId, actor.workspaceId, runId)})
    AND NOT EXISTS (SELECT 1 FROM ${agentRuns} prior WHERE prior.thread_id=r.thread_id
      AND prior."userId"=r."userId" AND prior."workspaceId"=r."workspaceId"
      AND (prior."startedAt" IS NOT NULL OR prior."sessionId" IS NOT NULL OR prior."deviceTokenId" IS NOT NULL
        OR prior."worktreePath" IS NOT NULL OR prior.status='succeeded'
        OR EXISTS (SELECT 1 FROM byos_native_runs native WHERE native."runId"=prior.id)))`
}

type QueuedStopCandidateRun = {
  id: string; workspaceId: string | null; status: string; stopRequestedAt: InstantValue
  startedAt: InstantValue; sessionId: string | null; deviceTokenId: string | null; leaseExpiresAt: InstantValue
  worktreePath: string | null; questionContinuation: unknown; runtimeBotId: string; issueId: string | null; deviceId: string | null; deviceRepoId: string | null
}

/** Shared by explicit Stop and a queued wake that observes Stop before any
 * provider work. A never-claimed continuation may still own its task's native
 * history, so checking only the current run's status is not enough to kill. */
export async function canAcknowledgeQueuedThreadStop(client: PoolClient, actor: Actor, run: QueuedStopCandidateRun, machine: ThreadMachineRecord | undefined) {
  if (run.workspaceId !== actor.workspaceId || run.status !== 'queued' || !run.stopRequestedAt || run.startedAt != null || run.sessionId != null ||
    run.deviceTokenId != null || run.leaseExpiresAt != null || run.worktreePath != null || run.questionContinuation != null) return false
  const legacyMachine = machine?.issueId === null
  if (machine && (machine.runId !== run.id || machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
    machine.state === 'ended' || machine.botId !== run.runtimeBotId || (!legacyMachine && machine.issueId !== run.issueId) ||
    machine.workerLeaseId || isTimestampLive(machine.workerLeaseUntil) ||
    machine.lifecycle?.requiresNativeExit === true)) return false
  if (machine && legacyMachine) {
    if (!machine.deviceId && machine.sandboxId && !run.issueId) {
      const fresh = new PgDialect().sqlToQuery(sql`SELECT 1 FROM ${agentRuns} r
        JOIN thread_machines m ON m."runId"=r.id WHERE r.id=${run.id} AND ${unboundAllocation(actor, run.id)}`)
      return Boolean((await client.query(fresh.sql, fresh.params)).rowCount)
    }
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
  const native = await client.query(THREAD_MACHINE_SQL.nativeHistoryCheck, [run.id, actor.userId, run.issueId, machine?.deviceId ?? null, legacyMachine])
  return native.rowCount === 0
}

/** A rejected first claim may leave no daemon journal or lifecycle to acknowledge
 * Stop. This host path handles only a bound, never-claimed run without native
 * continuity. Its frozen Profile and retry lineage are not proof of a claim.
 * Keep the original queued binding on an uncertain kill, so ordinary Stop can
 * retry; only a confirmed kill (including provider not-found) commits the end. */
export async function acknowledgeQueuedThreadStop(
  pool: Pool,
  actor: Actor,
  runId: string,
  provider: Pick<typeof threadMachineProvider, 'kill' | 'prepareKill'> = threadMachineProvider,
): Promise<boolean> {
  // This read releases its pool client before credential preparation. It is
  // only a preflight: every authority/native check is repeated under locks.
  const statement = new PgDialect().sqlToQuery(sql`SELECT m."snapshotId",m."operationId",m."sandboxId" FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=b."workspaceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND b."workspaceId"=${actor.workspaceId} AND r."workspaceId"=b."workspaceId" AND r.status='queued' AND r."stopRequestedAt" IS NOT NULL
      AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."leaseExpiresAt" IS NULL AND r."worktreePath" IS NULL AND r."questionContinuation" IS NULL
      AND m."sandboxId" IS NOT NULL AND m.state<>'ended' AND m."botId"=b."botId"
      AND ((${unboundAllocation(actor, runId)}) OR (m."issueId" IS NOT NULL AND m."issueId"=r."issueId") OR (m."issueId" IS NULL
        AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
        AND EXISTS(SELECT 1 FROM devices d JOIN device_repos repo ON repo."deviceId"=d.id AND repo."userId"=d."ownerId"
          WHERE d.id=m."deviceId" AND d."ownerId"=r."userId" AND d.kind='cloud' AND repo.id=m."repoId")))
      AND m."workerLeaseId" IS NULL AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now())
      AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
      AND NOT EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM ${agentRuns} source WHERE source.id<>r.id
        AND (m."issueId" IS NULL OR (source."userId"=r."userId" AND source."issueId" IS NOT DISTINCT FROM r."issueId")) AND source."deviceId"=m."deviceId"
        AND (source."sessionId" IS NOT NULL OR source."startedAt" IS NOT NULL OR source."deviceTokenId" IS NOT NULL OR source."worktreePath" IS NOT NULL
          OR EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=source.id)))`)
  const candidate = await pool.query(statement.sql, statement.params)
  if (!candidate.rowCount) return acknowledgeStandaloneStop(pool, actor, runId)
  const sponsored = candidate.rows[0]?.snapshotId === hostedSnapshot
  const kill = sponsored ? undefined : provider.prepareKill ? await provider.prepareKill(actor.userId, candidate.rows[0].sandboxId) : (sandboxId: string) => provider.kill(sandboxId, actor.userId)
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    const run = (await client.query(THREAD_MACHINE_SQL.lockQueuedStopRun, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!run) { await client.query('ROLLBACK'); return false }
    const machine = (await client.query(`SELECT * FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`, [runId, actor.userId, actor.workspaceId])).rows[0]
    // A native claim is authoritative even if a stale status says queued.
    // An adopted machine may retain the same task's native history without
    // retryOf/continuesRunId. Protect actual history on this task/device; a
    // frozen Profile or lineage id without a claim is not such history.
    if (!machine?.sandboxId || machine.sandboxId !== candidate.rows[0].sandboxId ||
      machine.operationId !== candidate.rows[0].operationId || !await canAcknowledgeQueuedThreadStop(client, actor, run, machine)) {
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
    await endStopRequestedRun(client, actor, runId, machine.sandboxId)
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  await afterRunEnded(actor.userId, runId)
  return true
}

/** Proof that this run's machine was transferred from its parent rather than
 * freshly allocated for this attempt. r/m are the current run and machine. */
function transferredStandaloneMachineProof() {
  return sql`m."sandboxId" IS NOT NULL AND m.state IN ('running','paused','error')
    AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
    AND EXISTS (SELECT 1 FROM ${agentRuns} p JOIN thread_machines old ON old."runId"=p.id
      WHERE p.id=COALESCE(r."retryOf",r."continuesRunId") AND p.thread_id=r.thread_id
        AND p."userId"=r."userId" AND p."workspaceId"=r."workspaceId"
        AND old."deviceId"=m."deviceId" AND old."repoId"=m."repoId"
        AND old.state='ended' AND old."sandboxId" IS NULL AND old.lifecycle->>'transferredAt' IS NOT NULL
        AND (p.report->'safePoint'->>'session'='exited' OR old.lifecycle->>'stoppedBeforeClaim'='true'
          OR (${cancelledBeforeLaunch('p')})))`
}

/** Whether the currently locked standalone run owns a transferred filesystem. */
export async function isTransferredStandaloneMachine(client: PoolClient, actor: Actor, runId: string) {
  const statement = new PgDialect().sqlToQuery(sql`SELECT 1 FROM ${agentRuns} r
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
      AND r."issueId" IS NULL AND r.thread_id IS NOT NULL AND m."issueId" IS NULL
      AND ${transferredStandaloneMachineProof()} LIMIT 1`)
  return Boolean((await client.query(statement.sql, statement.params)).rowCount)
}

/** A pending allocation has nothing to kill. A transferred machine already
 * contains the Thread's previous work, so only the unclaimed attempt ends. */
async function acknowledgeStandaloneStop(pool: Pool, actor: Actor, runId: string) {
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    const statement = new PgDialect().sqlToQuery(sql`
      SELECT m."botId",m."sandboxId",COALESCE(r."retryOf",r."continuesRunId") AS source
      FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
      JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
        AND r."issueId" IS NULL AND r.thread_id IS NOT NULL AND m."issueId" IS NULL
        AND r.status='queued' AND r."stopRequestedAt" IS NOT NULL AND r."questionContinuation" IS NULL
        AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."leaseExpiresAt" IS NULL
        AND r."deviceTokenId" IS NULL AND r."worktreePath" IS NULL
        AND NOT EXISTS (SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)
        AND m."workerLeaseId" IS NULL AND m."workerLeaseUntil" IS NULL
        AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
        AND ((m.state='starting' AND m."snapshotId"='pending' AND m."sandboxId" IS NULL AND m."deviceId" IS NULL)
          OR (${transferredStandaloneMachineProof()}))
      FOR UPDATE OF r,m`)
    const { rows: [row] } = await client.query(statement.sql, statement.params)
    if (!row || !await standaloneRunBound(client, actor.userId, actor.workspaceId, runId)) {
      await client.query('ROLLBACK')
      return false
    }
    let retain = Boolean(row.sandboxId)
    if (!retain && row.source) {
      const previous = await standaloneMachineSource(client, actor, row.source, { runId, botId: row.botId, stopping: true })
      if (!previous) { await client.query('ROLLBACK'); return false }
      if (previous.state !== 'ended') {
        await transferStandaloneMachine(client, actor, runId, row.botId, previous)
        retain = true
      }
    }
    await endStopRequestedRun(client, actor, runId, undefined, retain)
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  await afterRunEnded(actor.userId, runId)
  return true
}

type EndThreadMachineCommit = {
  sandboxId: string | null
  filesystemSnapshotId: string | null
  epoch: number
  hosted: boolean
  operationId: string | null
  creationPending: boolean
}

export async function readOwnedThreadMachine(pool: Pool, actor: Actor, runId: string, allowEnded: boolean): Promise<ThreadMachineRecord> {
  const machine = (await pool.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [runId, actor.userId, actor.workspaceId])).rows[0]
  if (!machine || (machine.state === 'ended' && !allowEnded)) throw new ComputerError(404, 'Thread unavailable')
  return machine
}

export async function prepareEndThreadMachine(
  client: PoolClient,
  actor: Actor,
  runId: string,
  machine: ThreadMachineRecord,
  expectedFence: ThreadMachineFence | undefined,
): Promise<{ early: ThreadMachineActionResult } | EndThreadMachineCommit> {
  // Task edits lock the task before their runs. Keep that order while
  // validating automatic retirement, so reopening cannot race a kill.
  const issue = expectedFence?.requireClosedTask && machine.issueId
    ? (await client.query(THREAD_MACHINE_SQL.lockEndIssue, [machine.issueId])).rows[0]
    : undefined
  const lockedRun = (await client.query(THREAD_MACHINE_SQL.lockEndRun, [runId, actor.userId])).rows[0]
  const locked = (await client.query<ThreadMachineRecord>('SELECT "sandboxId","deviceId","operationId","snapshotId","workerLeaseId","workerLeaseUntil",epoch,state,"filesystemSnapshotId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
  if (!locked) throw new ComputerError(404, 'Thread unavailable')
  if (expectedFence && (locked.epoch !== expectedFence.epoch || locked.sandboxId !== expectedFence.sandboxId)) {
    return { early: { runId, state: locked.state } }
  }
  if (expectedFence?.requireClosedTask && (!machine.issueId || (issue && !['done', 'canceled', 'duplicate'].includes(issue.status) && !issue.content?.attrs?.mikka?.deletedAt))) {
    return { early: { runId, state: locked.state } }
  }
  if (expectedFence?.requireArchived) {
    const proof = lockedRun?.report?.safePoint
    const checkpoint = (await client.query(THREAD_MACHINE_SQL.endCheckpoint, [runId, actor.userId])).rows[0]
    const checkpointAt = typeof proof?.checkpointTakenAt === 'string' ? new Date(proof.checkpointTakenAt).getTime() : NaN
    const observedAt = typeof proof?.observedAt === 'string' ? new Date(proof.observedAt).getTime() : NaN
    if (!isTerminalRunStatus(lockedRun?.status) || proof?.session !== 'exited' || proof.checkpoint !== 'ready' ||
      !checkpoint || checkpoint.unavailableReason || !Number.isFinite(checkpointAt) || !Number.isFinite(observedAt) ||
      checkpointAt !== new Date(checkpoint.takenAt).getTime() || observedAt < checkpointAt || observedAt > Date.now()) {
      return { early: { runId, state: locked.state } }
    }
  }
  const creationPending = !locked.sandboxId && Boolean(locked.workerLeaseId || locked.workerLeaseUntil)
  const stopped = await client.query(THREAD_MACHINE_SQL.endStopRun, [runId, actor.userId])
  if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
  await client.query(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),${COMPUTE_SECONDS_SQL},
    "workerLeaseId"=NULL,"workerLeaseUntil"=CASE WHEN $2 THEN COALESCE("workerLeaseUntil",now()) ELSE NULL END,
    "lifecycleAt"=CASE WHEN "sandboxId" IS NOT NULL OR $2 THEN now()+interval '30 seconds' ELSE NULL END,
    lifecycle=lifecycle||jsonb_build_object('phase','retire_requested','owner','run-recovery') WHERE "runId"=$1`, [runId, creationPending])
  // An adopted old row has given up its sandbox; its historical device ID
  // belongs to the new stage now. Only the machine still owning a sandbox
  // (or an in-flight creation) can revoke/retire that device.
  if (locked.sandboxId || creationPending) {
    await revokeDeviceTokens(client, locked.deviceId)
    await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=$1 AND "ownerId"=$2 AND kind=\'cloud\'', [locked.deviceId, actor.userId])
  }
  armDueTimerAfterCommit(client, 'run-recovery')
  await runChanged(client, runId)
  return { sandboxId: locked.sandboxId, filesystemSnapshotId: locked.filesystemSnapshotId, epoch: locked.epoch,
    hosted: locked.snapshotId === hostedSnapshot, operationId: locked.operationId, creationPending }
}

export async function finalizeEndedThreadMachine(
  pool: Pool,
  actor: Actor,
  runId: string,
  machine: ThreadMachineRecord,
  committed: EndThreadMachineCommit,
): Promise<void> {
  const { sandboxId, filesystemSnapshotId, epoch, hosted, operationId, creationPending } = committed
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
}
