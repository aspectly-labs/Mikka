import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import { and, eq, sql } from 'drizzle-orm'
import { agentRuns, agents, bots, deviceRepos, issues, threads } from '../db/schema'
import { runChanged } from '../live/panels'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { jsonbSafeDoubleSql } from '../primitives/jsonb-predicates'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { ComputerError } from '@/lib/computer/store'
import { threadMachineTemplateKind, type CloudTemplateKind } from '@/lib/cloud-template-models'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import type { E2BMachineSize } from './machine-pricing'
import { admittedTaskCompute, machineLeaseJoin, recordedMachineSize, taskMachineContinuationSource } from './task-compute-provider'
import { hostedSnapshot } from './sponsored-task'
import type { Actor } from './subagents'
import { COMPUTE_SECONDS_SQL, RetainedTaskMachineUnavailable, revokeDeviceTokens, THREAD_MACHINE_SQL } from './thread-machines'
import { type ThreadSnapshotRow } from './thread-machine-snapshots'

// Only the original machine may carry an acknowledged prelaunch cancellation
// forward. This receipt never proves a checkpoint or permits a new placement.
export function cancelledBeforeLaunch(alias: 'p' | 'r') {
  const run = sql.identifier(alias)
  const point = sql`${run}.report->'safePoint'`
  return sql`${run}.status='cancelled' AND ${run}."stopReason"='cancelled'
    AND ${run}."stopRequestedAt" IS NOT NULL AND ${run}."leaseExpiresAt" IS NULL
    AND ${run}."startedAt" IS NOT NULL AND ${run}."deviceTokenId" IS NOT NULL
    AND ${run}."sessionId" IS NULL AND ${run}."issueId" IS NULL
    AND ${point}->>'session'='not_started' AND ${point}->>'checkpoint'='unavailable'
    AND ${point}->>'observedAt' IS NOT NULL AND NOT (${point} ? 'checkpointTakenAt')
    AND (${point}->>'workspace'='ready' OR (${point}->>'workspace'='absent' AND ${run}."worktreePath" IS NULL))`
}

/** An already admitted next run gets a short transfer window.
 * The daemon must have closed the native session first; a status string alone
 * never authorizes moving a still executing VM. */
async function retainThreadMachineForHandoffLocked(client: PoolClient, actor: Actor, runId: string, nextRunId: string): Promise<boolean> {
  const { rows: [run] } = await drizzle(client).execute<{ id: string; agentDefinition: typeof agentRuns.$inferSelect['agentDefinition'] }>(sql`
    SELECT r.id,r."agentDefinition" FROM ${agentRuns} r JOIN ${issues} i ON i.id=r."issueId"
      WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r.status IN ('succeeded','failed','stopped','cancelled')
        AND r."stopRequestedAt" IS NULL AND r.report->'safePoint'->>'session' IN ('exited','idle')
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
        AND i.status NOT IN ('done','canceled','duplicate') AND i.content->'attrs'->'mikka'->>'deletedAt' IS NULL
        AND EXISTS (SELECT 1 FROM ${agentRuns} n JOIN computer_run_bindings b ON b."runId"=n.id
          WHERE n.id=${nextRunId} AND n."userId"=r."userId" AND n."issueId"=r."issueId" AND n.status='queued' AND n."threadRelation" IS DISTINCT FROM 'fork'
            AND ${taskMachineContinuationSource(sql`COALESCE(n."continuesRunId", n."retryOf")`, sql`n.thread_id`)}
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
  if (!machine.repoId) return false
  const sourceRepo = alias(deviceRepos, 'source')
  const targetRepo = alias(deviceRepos, 'target')
  const [placement] = await drizzle(client)
    .select({
      sourcePath: sourceRepo.repoPath,
      sourceRemote: sourceRepo.remoteUrl,
      targetPath: targetRepo.repoPath,
      targetRemote: targetRepo.remoteUrl,
      harness: sql<string>`COALESCE(${agentRuns.agentDefinition}->>'harness', ${agents.harness})`,
      agentDefinition: agentRuns.agentDefinition,
      threadRelation: agentRuns.threadRelation,
      retryOf: agentRuns.retryOf,
      continuesRunId: agentRuns.continuesRunId,
    })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.id, agentRuns.agentId), eq(agents.userId, agentRuns.userId)))
    .innerJoin(targetRepo, and(eq(targetRepo.id, agentRuns.deviceRepoId), eq(targetRepo.userId, agentRuns.userId)))
    .innerJoin(sourceRepo, and(eq(sourceRepo.id, machine.repoId), eq(sourceRepo.userId, agentRuns.userId)))
    .where(and(eq(agentRuns.id, nextRunId), eq(agentRuns.userId, actor.userId)))
  const nextKind = placement?.targetRemote ? placement.harness === 'claude_code' ? 'claude' : placement.harness === 'codex' ? 'codex' : null : 'desktop'
  const targetCompute = admittedTaskCompute(placement?.agentDefinition)
  const sourceCompute = admittedTaskCompute(run.agentDefinition)
  const sideRoot = placement?.threadRelation === 'side' && !placement.retryOf && !placement.continuesRunId
  if (!placement || sideRoot ||
    targetCompute?.provider !== 'e2b' || placement.sourcePath !== placement.targetPath || placement.sourceRemote !== placement.targetRemote || threadMachineTemplateKind(machine) !== nextKind ||
    (targetCompute.sku && sourceCompute?.sku && targetCompute.sku.size !== sourceCompute.sku.size) ||
    (placement.agentDefinition?.taskCompute?.requireVerifiedHardware === true && run.agentDefinition?.taskCompute?.requireVerifiedHardware !== true)) {
    return false
  }
  await client.query(`UPDATE thread_machines SET epoch=epoch+CASE WHEN lifecycle->>'handoffRunId'=$2 THEN 0 ELSE 1 END,
    lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','handoff','owner','run-recovery','handoffRunId',$2::text,'handoffUntil',floor(extract(epoch FROM (clock_timestamp()+interval '45 seconds'))*1000)::bigint),
    "lifecycleAt"=now()+interval '45 seconds' WHERE "runId"=$1`, [runId, nextRunId])
  await revokeDeviceTokens(client, machine.deviceId)
  await runChanged(client, runId)
  armDueTimerAfterCommit(client, 'run-recovery')
  return true
}

export async function retainThreadMachineForHandoff(pool: Pool, actor: Actor, runId: string, nextRunId: string, existing?: PoolClient): Promise<boolean> {
  const client = existing ?? await connectForCommitEffects(pool)
  try {
    if (!existing) await client.query('BEGIN')
    const retained = await retainThreadMachineForHandoffLocked(client, actor, runId, nextRunId)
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
  run: { issueId: string; runtimeBotId: string; repoPath: string; remoteUrl: string | null; thread_id: string | null; continuesRunId: string | null; retryOf: string | null },
  templateKind: CloudTemplateKind,
  requestedSize?: E2BMachineSize,
) {
  const sameThread = taskMachineContinuationSource(sql`${run.continuesRunId ?? run.retryOf}`, sql`${run.thread_id}`)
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
  if (running) await retainThreadMachineForHandoffLocked(client, actor, running.runId, runId)
  const { rows: [latest] } = await db.execute<TransferMachine & { size: string | null }>(sql`
    SELECT m.*, ${recordedMachineSize} AS size FROM thread_machines m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
      ${machineLeaseJoin}
    WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."issueId"=${run.issueId} AND m."runId"<>${runId} AND ${sameThread}
      AND (m.state='paused' OR (m.state='running' AND m.lifecycle->>'phase'='handoff' AND m.lifecycle->>'handoffRunId'=${runId}::text
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
        AND COALESCE(${sql.raw(jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil'))},0)<=extract(epoch FROM clock_timestamp())*1000))
      AND NOT (m.lifecycle ? 'portableWorkspaceRestorePending')
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now()) AND m."sandboxId" IS NOT NULL AND m."deviceId" IS NOT NULL
      AND r.status IN ('succeeded','failed','stopped','cancelled')
      AND NOT ${sql.raw(THREAD_MACHINE_SQL.unconfirmedNativeExitSql)}
      AND repo."repoPath"=${run.repoPath} AND repo."remoteUrl" IS NOT DISTINCT FROM ${run.remoteUrl}
      AND (${templateKind}::text IS NULL OR m."templateKind"=${templateKind} OR (m."templateKind" IS NULL AND m."snapshotId"=${templateKind}))
    ORDER BY m."lastActiveAt" DESC LIMIT 1 FOR UPDATE OF m`)
  // Check size after LIMIT 1 so a mismatch cannot select an older workspace.
  const previous = latest?.state === 'paused' && requestedSize && latest.size !== null && latest.size !== requestedSize
    ? null : latest
  if (!previous) {
    const busy = await db.execute(sql`SELECT 1 FROM thread_machines m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN ${deviceRepos} repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
      WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
        AND m."issueId"=${run.issueId} AND m."runId"<>${runId} AND ${sameThread} AND m.state='paused'
        AND m."sandboxId" IS NOT NULL AND (m."workerLeaseUntil">now() OR r.status NOT IN ('succeeded','failed','stopped','cancelled')
          OR ${sql.raw(THREAD_MACHINE_SQL.unconfirmedNativeExitSql)})
        AND repo."repoPath"=${run.repoPath} AND repo."remoteUrl" IS NOT DISTINCT FROM ${run.remoteUrl}
        AND (${templateKind}::text IS NULL OR m."templateKind"=${templateKind} OR (m."templateKind" IS NULL AND m."snapshotId"=${templateKind})) LIMIT 1`)
    if (busy.rowCount) throw new ComputerError(409, 'Task runtime maintenance in progress')
    return null
  }
  return transferMachine(client, actor, runId, run, previous)
}

/** The Foreman queued this child on the original desktop checkout.
 * Roll back a competing transfer and refuse to replace a lost sandbox. */
export function retainedDesktopContinuation(run: Pick<typeof agentRuns.$inferSelect,
  'issueId' | 'continuesRunId' | 'dispatchKey' | 'deviceId' | 'deviceRepoId'> & { remoteUrl: string | null },
  machine: { sandboxId: string | null; deviceId: string | null; repoId: string | null } | undefined) {
  if (run.remoteUrl || !run.issueId || !run.continuesRunId || !run.dispatchKey?.startsWith('standalone:')) return false
  if (!machine?.sandboxId || machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId)
    throw new RetainedTaskMachineUnavailable()
  return true
}

type TransferMachine = ThreadSnapshotRow & {
  runId: string; deviceId: string; repoId: string; state: string; snapshotId: string; snapshotTakenAt: Date | null
}

type StandaloneReuse = 'quota' | 'lease_lost' | 'followup'

/** A new native session can keep the worktree only when this exact owner
 * submission, execution grant and successor all name the same choice. */
const ownerSelectedAccount = sql`n."agentDefinition"#>>'{modelDispatch,mode}'='picked'
  AND n."sessionId" IS NULL AND n."questionContinuation" IS NULL
  AND EXISTS (
    SELECT 1 FROM factory_thread_turns f
    JOIN factory_attempts handoff ON handoff.id=f.attempt_id AND handoff.stage='clarify' AND handoff.status='passed'
      AND handoff.output->>'foremanOutcome'='execution'
      AND handoff.output#>>'{delegation,continuation,runId}'=r.id::text
    JOIN factory_attempts worker ON worker."runId"=n.id AND worker.stage='execute'
      AND worker."taskId"=handoff."taskId" AND worker.output->>'foremanEventId'=handoff.id::text
    JOIN factory_tasks task ON task.id=worker."taskId" AND task."attemptId"=worker.id AND task.status<>'revoked'
      AND task."userId"=r."userId" AND task."workspaceId"=r."workspaceId" AND task."threadId"=r.thread_id
      AND task."botId"=r."botId" AND task."issueId" IS NULL
    WHERE f.worker_run_id=n.id AND f.thread_id=r.thread_id AND f.owner_id=r."userId" AND f.workspace_id=r."workspaceId"
      AND f.bot_id=r."botId" AND f.outcome='execution' AND f.request_hash=n."dispatchFingerprint"
      AND n."dispatchKey"='thread:' || r.id::text || ':' || f.attempt_id::text
      AND f.settings#>>'{workerModel,model}'=n."agentDefinition"->>'model'
      AND f.settings#>'{workerModel,source}'=n."agentDefinition"#>'{modelDispatch,entry,source}'
      AND (f.settings#>>'{workerModel,effort}' IS NULL OR f.settings#>>'{workerModel,effort}'=
        COALESCE(n."agentDefinition"#>>'{agentProfile,effort}',n."agentDefinition"#>>'{modelDispatch,effort}')))`

/** Check the retained machine before queueing, then repeat under write locks
 * with the exact persisted successor before moving custody. A quota fallback
 * may change its model credential, never its placement or harness. */
export async function standaloneMachineSource(client: Pick<PoolClient, 'query'>, actor: Actor, sourceId: string,
  request: StandaloneReuse | { runId: string; botId: string; stopping?: boolean }, foremanAttemptId?: string) {
  const { LEASED_RUN_STATUSES } = await import('../run-retry')
  // After admission the successor owns the current attempt, while the
  // predecessor still owns the machine until this transfer commits.
  const currentId = typeof request === 'object' ? request.runId : sourceId
  const terminal = sql`r.status IN ('succeeded','failed','stopped','cancelled')`
  const lost = sql`r.status='failed' AND r."stopReason"='device_lost'`
  const exhausted = sql`r.status='failed' AND r."stopReason" IN ('quota_exhausted','provider_failure')`
  const exited = sql`r.report->'safePoint'->>'session'='exited'`
  const settled = sql`r.report->'safePoint'->>'session' IN ('exited','idle')`
  let eligible = terminal
  if (request === 'quota') {
    eligible = sql`r."stopRequestedAt" IS NULL AND ${exited}
      AND ((r.status='paused' AND r."pauseReason"='quota_exhausted') OR (${exhausted}))`
  } else if (request === 'lease_lost') {
    eligible = sql`r."stopRequestedAt" IS NULL AND ((${lost}) OR
      (r.status::text = ANY(${sql.param(LEASED_RUN_STATUSES)}::text[]) AND r."leaseExpiresAt"<=now()))`
  } else if (typeof request === 'object') {
    const sameModel = sql`n."agentDefinition"->>'model'=r."agentDefinition"->>'model'
      AND n."agentDefinition"->'modelDispatch' IS NOT DISTINCT FROM r."agentDefinition"->'modelDispatch'
      AND n."agentDefinition"->'executionIdentity'=r."agentDefinition"->'executionIdentity'`
    eligible = sql`c.id=${request.botId} AND ${terminal} AND EXISTS (
      SELECT 1 FROM ${agentRuns} n WHERE n.id=${request.runId} AND n.thread_id=t.id
        AND n."userId"=r."userId" AND n."workspaceId"=r."workspaceId" AND n."agentId"=r."agentId"
        AND n."deviceId"=r."deviceId" AND n."deviceRepoId"=r."deviceRepoId"
        AND n."baseBranch" IS NOT DISTINCT FROM r."baseBranch"
        AND n."agentDefinition"->>'harness'=r."agentDefinition"->>'harness'
        AND n."agentDefinition"->'projectExecution'=r."agentDefinition"->'projectExecution'
        AND n."agentDefinition"->'taskCompute' IS NOT DISTINCT FROM r."agentDefinition"->'taskCompute'
        AND n.status='queued' AND (n."stopRequestedAt" IS NOT NULL)=${request.stopping === true}
        AND n."issueId" IS NULL AND n."botId"=r."botId" AND n."deletedAt" IS NULL
        AND ((n."continuesRunId"=r.id AND n."retryOf" IS NULL AND ((${sameModel}) OR (${ownerSelectedAccount})))
          OR (n."retryOf"=r.id AND n."continuesRunId" IS NULL AND r."stopRequestedAt" IS NULL
            AND ((${lost} AND n.attempt=r.attempt+1 AND ${sameModel})
              OR (${exhausted} AND n.attempt=r.attempt AND ${exited})))))`
  }
  // Only explicit follow-ups can restart a failed or stopped first allocation.
  // Require confirmed retirement and no worktree or native history to lose.
  const explicit = typeof request === 'object'
    ? sql`EXISTS (SELECT 1 FROM ${agentRuns} child WHERE child.id=${request.runId} AND child."continuesRunId"=r.id)`
    : sql`${request === 'followup'}`
  // Completion can wake the queue while provider.info is in flight. A
  // successful exit lets the successor supersede observation/parking only.
  // Park takes the same run and machine locks before issuing a provider pause.
  const completedTurn = sql`${explicit} AND r.status='succeeded' AND r."stopRequestedAt" IS NULL
    AND r."leaseExpiresAt" IS NULL AND ${settled} AND m."workerLeaseId" IS NULL
    AND m.state IN ('running','paused') AND m."snapshotState" IS DISTINCT FROM 'creating'
    AND m.lifecycle->>'owner'='run-recovery'`
  const stoppedUnclaimed = sql`${explicit} AND r.status='stopped' AND r."stopRequestedAt" IS NOT NULL
    AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL
    AND r."leaseExpiresAt" IS NULL AND r."worktreePath" IS NULL
    AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
    AND NOT EXISTS (SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)`
  const retained = sql`(${stoppedUnclaimed}) AND m.lifecycle->>'stoppedBeforeClaim'='true'`
  const restart = sql`((${explicit} AND ${lost} AND r."stopRequestedAt" IS NULL) OR (${stoppedUnclaimed}))
    AND m.state='ended' AND m."sandboxId" IS NULL AND m.lifecycle->>'phase'='retired'
    AND NOT EXISTS (SELECT 1 FROM ${agentRuns} prior WHERE prior.thread_id=t.id
      AND prior."workspaceId"=t.workspace_id AND prior."userId"=t.owner_id
      AND (prior."startedAt" IS NOT NULL OR prior."sessionId" IS NOT NULL OR prior."deviceTokenId" IS NOT NULL
        OR prior."worktreePath" IS NOT NULL OR prior.status='succeeded' OR prior."retryOf" IS NOT NULL
        OR EXISTS (SELECT 1 FROM byos_native_runs native WHERE native."runId"=prior.id)))`
  const statement = new PgDialect().sqlToQuery(sql`
    SELECT m.*,repo."remoteUrl",r."agentDefinition"->>'harness' AS harness FROM ${agentRuns} r
    JOIN ${threads} t ON t.id=r.thread_id AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."deviceId"=r."deviceId" AND repo."userId"=r."userId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.kind='cloud' AND d.enabled
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      AND b."workspaceId"=r."workspaceId"
    JOIN ${bots} c ON c.id=b."botId" AND c."ownerId"=b."ownerId" AND c."workspaceId"=b."workspaceId" AND c."archivedAt" IS NULL
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId" AND m."botId"=b."botId"
    WHERE r.id=${sourceId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
      AND EXISTS (${standaloneRunBinding(actor.userId, actor.workspaceId, currentId, false, request === 'followup' ? foremanAttemptId : undefined)})
      AND ${eligible} AND r.kind='implement' AND r."parentRunId" IS NULL AND r."threadRelation" IS NULL
      AND t.kind='work' AND t.issue_id IS NULL AND t.bot_id=c.id AND t.archived_at IS NULL
      AND r."issueId" IS NULL AND r."botId"=t.bot_id AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
      AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
      AND m."issueId" IS NULL AND m."snapshotId"<>${hostedSnapshot}
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now())
      AND (COALESCE(${sql.raw(jsonbSafeDoubleSql('m.lifecycle', 'reconcileUntil'))},0)<=extract(epoch FROM clock_timestamp())*1000
        OR (${completedTurn}))
      AND ((${restart}) OR (d."removedAt" IS NULL AND m."sandboxId" IS NOT NULL
        AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
        AND (m.state='paused' OR (m.state='running' AND COALESCE(m.lifecycle->>'phase','') IN ('','created','resumed','active'))
          OR ((${completedTurn}) AND m.lifecycle->>'phase'='pause_requested')
          OR (m.state='error' AND ${retained}))
        AND ((${retained}) OR (${explicit} AND ${cancelledBeforeLaunch('r')})
          OR (${settled} OR (m.state='paused' AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL))
          AND NOT ${sql.raw(THREAD_MACHINE_SQL.unconfirmedNativeExitSql)})))
      AND NOT EXISTS (SELECT 1 FROM coding_review_sessions s WHERE s."runId"=r.id)
    ${typeof request === 'object' ? sql`FOR UPDATE OF r,m` : sql`FOR SHARE OF r,m`} FOR SHARE OF t,c,b,d,repo`)
  const { rows: [previous] } = await client.query<TransferMachine & { remoteUrl: string | null; harness: string }>(
    statement.sql, statement.params)
  if (!previous || (previous.harness !== 'claude_code' && previous.harness !== 'codex')) return null
  if (previous.state === 'ended') return previous
  const kind = previous.remoteUrl ? previous.harness === 'claude_code' ? 'claude' : 'codex' : 'desktop'
  return threadMachineTemplateKind(previous) === kind ? previous : null
}

export async function canReuseStandaloneMachine(client: Pick<PoolClient, 'query'>, actor: Actor, sourceId: string, mode: StandaloneReuse, foremanAttemptId?: string) {
  return Boolean(await standaloneMachineSource(client, actor, sourceId, mode, foremanAttemptId))
}

export async function adoptStandaloneMachine(client: PoolClient, actor: Actor, runId: string, botId: string, sourceId: string) {
  const previous = await standaloneMachineSource(client, actor, sourceId, { runId, botId })
  if (!previous) throw new RetainedTaskMachineUnavailable()
  if (previous.state === 'ended') return null
  return transferStandaloneMachine(client, actor, runId, botId, previous)
}

export async function transferStandaloneMachine(client: PoolClient, actor: Actor, runId: string, botId: string, previous: TransferMachine) {
  await client.query('UPDATE device_tokens SET "revokedAt"=now() WHERE "boundDeviceId"=$1 AND "userId"=$2 AND "revokedAt" IS NULL',
    [previous.deviceId, actor.userId])
  return transferMachine(client, actor, runId, { issueId: null, runtimeBotId: botId }, previous)
}

async function transferMachine(client: PoolClient, actor: Actor, runId: string,
  run: { issueId: string | null; runtimeBotId: string }, previous: TransferMachine) {
  const { rows: [transfer] } = await client.query<{ transferredAt: string }>(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"sandboxId"=NULL,"lifecycleAt"=NULL,
    ${COMPUTE_SECONDS_SQL},
    lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','transferred','transferredAt',GREATEST(clock_timestamp(),"runningSince"))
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
