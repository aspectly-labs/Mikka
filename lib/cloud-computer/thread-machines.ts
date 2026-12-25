import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { afterRunEnded } from '@/lib/run-completion-effects'
import type { Actor } from './subagents'
import type { ParkThreadMachineResult, ThreadMachineActionResult } from './machine-types'
import {
  assertTaskMachineAvailableImpl,
  threadDesktop,
  threadMachineProvider,
  type ThreadMachineFence,
  type ThreadMachineSql,
} from './thread-machine-shared'
import { restoreThreadMachineFromSnapshotImpl } from './thread-machine-snapshots'
import { parkThreadMachineImpl } from './thread-machine-park'
import {
  acknowledgeQueuedThreadStopImpl,
  finalizeEndedThreadMachine,
  prepareEndThreadMachine,
  readOwnedThreadMachine,
  retainThreadMachineForHandoffImpl,
  threadMachineActionImpl,
} from './thread-machine-actions'
import { lockQuestionRuntimeUpgradeImpl, type QuestionRuntimeUpgrade } from './thread-machine-bootstrap'
import { ensureThreadMachineImpl, type EnsureThreadMachineProvider } from './thread-machine-provision'

export {
  lockTaskMachine,
  RetainedTaskMachineUnavailable,
  sandboxGone,
  TaskComputeUnavailable,
  TaskMachineOccupied,
  threadMachineArchiveProvider,
  threadMachineProvider,
  threadMachineStartFailure,
  type ThreadMachineFence,
} from './thread-machine-shared'

// These queries bind m to the machine and r to its source run. Host lease
// recovery can write a terminal status without stopping a claimed native process.
const unconfirmedNativeExitSql = `((m.lifecycle->>'requiresNativeExit' IS NOT DISTINCT FROM 'true'
  OR r."stopRequestedAt" IS NOT NULL OR (r."stopReason"='device_lost'
    AND (r."startedAt" IS NOT NULL OR r."sessionId" IS NOT NULL OR r."deviceTokenId" IS NOT NULL)))
  IS TRUE AND r.report->'safePoint'->>'session' IS DISTINCT FROM 'exited')`

const THREAD_MACHINE_SQL: ThreadMachineSql = {
  unconfirmedNativeExitSql,
  recordThreadSandbox: `WITH parent AS MATERIALIZED (SELECT id FROM agent_runs WHERE id=$1 FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=$2,"runningSince"=COALESCE(m."runningSince",clock_timestamp()),"restoreStartedAt"=NULL,
      lifecycle=CASE WHEN $4::boolean THEN (m.lifecycle-'portableWorkspaceRestore')||'{"portableWorkspaceRestorePending":true}'::jsonb
        WHEN m."sandboxId" IS DISTINCT FROM $2 THEN m.lifecycle-'portableWorkspaceRestore'-'portableWorkspaceRestorePending'
        ELSE m.lifecycle END
    FROM parent WHERE m."runId"=parent.id AND m."workerLeaseId"=$3 AND m.state<>'ended' RETURNING m."runId"`,
  recordCancelledSandbox: `WITH parent AS MATERIALIZED (SELECT id FROM agent_runs WHERE id=$1 FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=$2,"workerLeaseUntil"=NULL,"lifecycleAt"=now()
    FROM parent WHERE m."runId"=parent.id AND m.state='ended' AND m."operationId"=$3 AND m."sandboxId" IS NULL RETURNING m."runId"`,
  restoreRun: `SELECT r.*,b."workspaceId",repo."repoPath",repo."remoteUrl"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 FOR UPDATE OF r`,
  stopQueuedRun: `UPDATE agent_runs SET status='stopped',"finishedAt"=COALESCE("finishedAt",now()),"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND status='queued' RETURNING id`,
  nativeHistoryCheck: `SELECT 1 FROM byos_native_runs WHERE "runId"=$1
    UNION ALL SELECT 1 FROM agent_runs source WHERE source.id<>$1
      AND ($5::boolean OR (source."userId"=$2 AND source."issueId" IS NOT DISTINCT FROM $3::uuid))
      AND source."deviceId"=$4 AND (source."sessionId" IS NOT NULL OR source."startedAt" IS NOT NULL
        OR source."deviceTokenId" IS NOT NULL OR EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=source.id))
    LIMIT 1`,
  queuedStopCandidate: `SELECT m."snapshotId",m."operationId",m."sandboxId" FROM agent_runs r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=b."workspaceId"
    WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId" AND r.status='queued' AND r."stopRequestedAt" IS NOT NULL
      AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."leaseExpiresAt" IS NULL AND r."questionContinuation" IS NULL
      AND m."sandboxId" IS NOT NULL AND m.state<>'ended' AND m."botId"=b."botId"
      AND ((m."issueId" IS NOT NULL AND m."issueId"=r."issueId") OR (m."issueId" IS NULL
        AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
        AND EXISTS(SELECT 1 FROM devices d JOIN device_repos repo ON repo."deviceId"=d.id AND repo."userId"=d."ownerId"
          WHERE d.id=m."deviceId" AND d."ownerId"=r."userId" AND d.kind='cloud' AND repo.id=m."repoId")))
      AND m."workerLeaseId" IS NULL AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now())
      AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
      AND NOT EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM agent_runs source WHERE source.id<>r.id
        AND (m."issueId" IS NULL OR (source."userId"=r."userId" AND source."issueId" IS NOT DISTINCT FROM r."issueId")) AND source."deviceId"=m."deviceId"
        AND (source."sessionId" IS NOT NULL OR source."startedAt" IS NOT NULL OR source."deviceTokenId" IS NOT NULL
          OR EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=source.id)))`,
  lockQueuedStopRun: `SELECT r.*,b."botId" AS "runtimeBotId"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId" FOR UPDATE OF r`,
  adoptBusyCheck: `SELECT 1 FROM thread_machines m JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
      WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=$1 AND m."workspaceId"=$2 AND m."issueId"=$3 AND m."runId"<>$4 AND m.state='paused'
        AND m."sandboxId" IS NOT NULL AND (m."workerLeaseUntil">now() OR r.status NOT IN ('succeeded','failed','stopped','cancelled')
          OR ${unconfirmedNativeExitSql})
        AND repo."repoPath"=$5 AND repo."remoteUrl" IS NOT DISTINCT FROM $6
        AND ($7::text IS NULL OR m."templateKind"=$7 OR (m."templateKind" IS NULL AND m."snapshotId"=$7)) LIMIT 1`,
  handoffPlacement: `SELECT source."repoPath" AS "sourcePath",source."remoteUrl" AS "sourceRemote",
      target."repoPath" AS "targetPath",target."remoteUrl" AS "targetRemote",COALESCE(n."agentDefinition"->>'harness',a.harness) AS harness,
      n."agentDefinition" AS "agentDefinition",n."threadRelation"
      FROM agent_runs n JOIN agents a ON a.id=n."agentId" AND a."userId"=n."userId"
      JOIN device_repos target ON target.id=n."deviceRepoId" AND target."userId"=n."userId"
      JOIN device_repos source ON source.id=$3 AND source."userId"=n."userId"
      WHERE n.id=$1 AND n."userId"=$2`,
  lockParkRun: 'SELECT status,"leaseExpiresAt","stopRequestedAt","stopReason","startedAt","sessionId","deviceTokenId","pauseReason",report,"agentDefinition" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE',
  activeReviewHold: `SELECT max(s."expiresAt") AS until FROM coding_review_sessions s
        JOIN issues i ON i.id=s."taskId" WHERE s."runId"=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3
          AND s."sandboxId"=$4 AND s."machineEpoch"=$5 AND s."machineOperationId"=$6
          AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
          AND i."ownershipState"='bound' AND i."workspaceId"=s."workspaceId"
          AND i.status NOT IN ('done','canceled','duplicate')
          AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL`,
  questionUpgradeDetails: `SELECT to_jsonb(q) AS question,to_jsonb(r) AS run,to_jsonb(origin.*) AS origin,e."eventId",e.request,e.result
    FROM factory_questions q
    JOIN factory_attempts a ON a.id=$4 AND a."taskId"=q."taskId" AND a.stage=$5 AND a.status='running'
    JOIN agent_runs r ON r.id=a."runId" AND r.id=q."continuationRunId" AND r."userId"=q."userId" AND r."issueId"=q."issueId"
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=$7
    JOIN agent_runs origin ON origin.id=q."originRunId" AND origin."userId"=q."userId" AND origin."issueId"=q."issueId"
    JOIN factory_events e ON e."taskId"=q."taskId" AND e.request->>'kind' IN ('question_resume','question_recover') AND e.result->>'continuationRunId'=r.id::text
    WHERE q.id=$1 AND q."userId"=$2 AND q."taskId"=$3 AND q.stage=$5 AND q.status='resuming'
      AND q."candidateId" IS NOT DISTINCT FROM $6::uuid AND a."candidateId" IS NOT DISTINCT FROM $6::uuid
      AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp()) AND q."answerId" IS NOT NULL
      AND r.id=$8 AND r.status='queued' AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."stopRequestedAt" IS NULL
      AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=clock_timestamp())
      AND r."questionContinuation"->>'questionId'=q.id::text AND r."questionContinuation"->>'requireSessionResume'='true'
      AND r."questionContinuation"->>'originRunId'=origin.id::text AND r."questionContinuation"->>'originSessionId'=q."originSessionId"
      AND origin.status='stopped' AND origin."stopRequestedAt" IS NULL AND origin."sessionId"=q."originSessionId"
      AND origin."deviceId"=r."deviceId" AND origin."deviceRepoId"=r."deviceRepoId" AND origin."agentId"=r."agentId"
    FOR SHARE OF q,a,origin,e`,
  unclaimedQuestionTask: `SELECT t.* FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage='spec' AND a.status='blocked' AND a."candidateId" IS NULL
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN factory_questions q ON q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
      AND q.id::text=r."questionContinuation"->>'questionId' AND q."continuationRunId"=r.id
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=t."userId"
    WHERE r.id=$1 AND t."userId"=$2 AND b."workspaceId"=$3
      AND t.stage='spec' AND t.status='blocked' AND t."candidateId" IS NULL
      AND q.stage='spec' AND q.status='blocked' AND q."candidateId" IS NULL
      AND r.status='failed' AND r."sessionId" IS NULL AND r."startedAt" IS NULL
    FOR UPDATE OF t`,
  unclaimedQuestionDevice: `SELECT 1 FROM devices d JOIN agent_runs r ON r."deviceId"=d.id AND r."userId"=d."ownerId"
    WHERE r.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true FOR SHARE OF d`,
  ensureLookupRun: `SELECT r.* FROM agent_runs r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId"`,
  taskOwnerIssue: 'SELECT "issueId" FROM agent_runs WHERE id=$1 AND "userId"=$2',
  provisionRun: (refreshRuntime: boolean) => `SELECT r.*${refreshRuntime ? ',r."stopRequestedAt"::text AS "registrationStopRequestedAt"' : ''},r."baseBranch" AS "runBaseBranch",COALESCE(r."agentDefinition"->>'harness',agent.harness) AS "runHarness",b."workspaceId",b."botId" AS "runtimeBotId",repo."repoPath",repo."remoteUrl",repo."baseBranch",repo."verifyCommand"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      LEFT JOIN agents agent ON agent.id=r."agentId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      JOIN cloud_machines m ON m."workspaceId"=b."workspaceId" AND m."ownerId"=b."ownerId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId" FOR UPDATE OF r FOR SHARE OF repo`,
  questionSource: `SELECT 1 FROM factory_questions q
        JOIN agent_runs origin ON origin.id=q."originRunId" AND origin."userId"=q."userId" AND origin."issueId"=q."issueId"
        JOIN computer_run_bindings b ON b."runId"=origin.id AND b."ownerId"=origin."userId"
        JOIN thread_machines m ON m."runId"=origin.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
        WHERE q.id=$1 AND q."userId"=$2 AND q."continuationRunId"=$3
          AND q.status=CASE WHEN $13::boolean THEN 'blocked' ELSE 'resuming' END
          AND q."originRunId"=$4 AND q."originSessionId"=$5 AND origin."sessionId"=$5
          AND origin.status='stopped' AND origin."agentId"=$6 AND origin."deviceId"=$7 AND origin."deviceRepoId"=$8
          AND b."workspaceId"=$9 AND b."botId"=$10 AND m.state='ended' AND m."sandboxId" IS NULL
          AND m."deviceId"=$7 AND m."repoId"=$8 AND m."issueId"=$11 AND m."snapshotId"=$12
          AND (NOT $13::boolean OR EXISTS (SELECT 1 FROM factory_tasks t
            JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
            WHERE t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId" AND t.status='blocked'
              AND a."runId"=$3 AND t."candidateId" IS NOT DISTINCT FROM q."candidateId"))
        FOR SHARE OF q,origin,b,m`,
  refreshIdleDevice: `SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true
        AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r."deviceId"=d.id AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`,
  retainedIdleDevice: `SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true
        AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=d.id AND active.id<>$3
          AND active.status NOT IN ('succeeded','failed','stopped','cancelled'))`,
  postConnectRun: 'SELECT status,"stopRequestedAt" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE',
  lockRun: 'SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE',
  questionUpgradeFence: `UPDATE thread_machines m SET state=CASE WHEN state='running' THEN 'error' ELSE state END
          WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."deviceId"=$5
            AND m."workerLeaseId"=$6 AND m."workerLeaseUntil">now() AND m.state<>'ended'
            AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=m."deviceId" AND active.id<>$1
              AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) RETURNING m."runId"`,
  maintenanceHeld: `SELECT 1 FROM thread_machines m JOIN devices d ON d.id=m."deviceId" AND d."ownerId"=m."ownerId" AND d.kind='cloud' AND (d.enabled=true OR $8::boolean)
            WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."deviceId"=$5
              AND m."workerLeaseId"=$6 AND m."workerLeaseUntil">now() AND m.state<>'ended'
              AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=m."deviceId" AND active."userId"=m."ownerId"
                AND (NOT $7::boolean OR active.id<>$1) AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) FOR UPDATE OF m`,
  maintenanceIdle: `SELECT 1 FROM thread_machines m JOIN agent_runs current ON current.id=m."runId" AND current."userId"=m."ownerId"
        WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."workerLeaseId"=$5 AND m."workerLeaseUntil">now() AND m.state<>'ended'
          AND (NOT $6::boolean OR (current.status='queued' AND current."stopRequestedAt" IS NULL AND (current."leaseExpiresAt" IS NULL OR current."leaseExpiresAt"<=now())))
          AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r."deviceId"=m."deviceId" AND r."userId"=m."ownerId"
            AND (NOT $6::boolean OR r.id<>$1) AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`,
  lockRunWithStop: 'SELECT *,"stopRequestedAt"::text AS "registrationStopRequestedAt" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE',
  updateQueuedRunBinding: 'UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,"agentDefinition"=COALESCE($5::jsonb,"agentDefinition") WHERE id=$1 AND "userId"=$4 AND status=\'queued\'',
  retainedFailureCleanup: `UPDATE thread_machines m SET state=CASE WHEN EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=m."runId" AND r.status='queued'
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())) THEN 'error' ELSE m.state END,
        "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "sandboxId"=$4 AND "workerLeaseId"=$5 AND state<>'ended'`,
  lockEndIssue: 'SELECT status,content FROM issues WHERE id=$1 FOR SHARE',
  lockEndRun: 'SELECT status,report FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE',
  endCheckpoint: 'SELECT "takenAt","unavailableReason" FROM run_checkpoints WHERE "runId"=$1 AND "userId"=$2',
  endStopRun: `UPDATE agent_runs SET status='stopped',"stopRequestedAt"=COALESCE("stopRequestedAt",now()),"finishedAt"=COALESCE("finishedAt",now())
        WHERE id=$1 AND "userId"=$2 AND status NOT IN ('succeeded','failed','stopped','cancelled') RETURNING id`,
}

function buildBootstrapPublishCommand(handoff: string) {
    const publish = `install -o user -g user -m 600 ${handoff} /home/user/.mikka/bootstrap.next && install -o user -g user -m 600 ${handoff}.run /home/user/.mikka/initial-run.next && mv /home/user/.mikka/initial-run.next /home/user/.mikka/initial-run.json && install -o user -g user -m 600 ${handoff}.claude /home/user/.mikka/anonymous-claude.next && mv /home/user/.mikka/anonymous-claude.next /home/user/.mikka/anonymous-claude.json && install -o user -g user -m 600 ${handoff}.codex /home/user/.mikka/anonymous-codex.next && mv /home/user/.mikka/anonymous-codex.next /home/user/.mikka/anonymous-codex.json && mv /home/user/.mikka/bootstrap.next /home/user/.mikka/bootstrap.json && unlink ${handoff} && unlink ${handoff}.run && unlink ${handoff}.claude && unlink ${handoff}.codex`
    return publish
}

/** Register only while this provisioning lease still owns a non-ended row. */
export async function recordThreadSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, leaseId: string, stagePortableWorkspace = false) {
  const recorded = Boolean((await pool.query(THREAD_MACHINE_SQL.recordThreadSandbox, [runId, sandboxId, leaseId, stagePortableWorkspace])).rowCount)
  if (recorded) taskActivityChanged(pool, runId)
  return recorded
}

export async function recordCancelledSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, operationId: string) {
  const recorded = Boolean((await pool.query(THREAD_MACHINE_SQL.recordCancelledSandbox, [runId, sandboxId, operationId])).rowCount)
  if (recorded) taskActivityChanged(pool, runId)
  return recorded
}

export async function restoreThreadMachineFromSnapshot(
  pool: Pool, actor: Actor, runId: string, leaseId: string,
  expected: { sandboxId: string | null; kind?: string | null }, template: string,
  provider: Pick<typeof threadMachineProvider, 'create'>,
) {
  return restoreThreadMachineFromSnapshotImpl(pool, actor, runId, leaseId, expected, template, provider, THREAD_MACHINE_SQL)
}

export async function acknowledgeQueuedThreadStop(
  pool: Pool, actor: Actor, runId: string,
  provider: Pick<typeof threadMachineProvider, 'kill' | 'prepareKill'> = threadMachineProvider,
): Promise<boolean> {
  return acknowledgeQueuedThreadStopImpl(pool, actor, runId, THREAD_MACHINE_SQL, provider)
}

export async function assertTaskMachineAvailable(tx: PoolClient, actor: Actor, issueId: string, exceptRunId?: string) {
  return assertTaskMachineAvailableImpl(tx, actor, issueId, unconfirmedNativeExitSql, exceptRunId)
}

export async function retainThreadMachineForHandoff(pool: Pool, actor: Actor, runId: string, nextRunId: string, existing?: PoolClient): Promise<boolean> {
  return retainThreadMachineForHandoffImpl(pool, actor, runId, nextRunId, THREAD_MACHINE_SQL, existing)
}

export async function parkThreadMachine(
  pool: Pool, actor: Actor, runId: string,
  pause?: (sandboxId: string) => Promise<unknown>,
  readTail?: (sandboxId: string) => Promise<string | null>,
  existing?: PoolClient, expectedFence?: ThreadMachineFence,
): Promise<ParkThreadMachineResult> {
  return parkThreadMachineImpl(pool, actor, runId, THREAD_MACHINE_SQL, pause, readTail, existing, expectedFence)
}

export async function lockQuestionRuntimeUpgrade(tx: PoolClient, actor: Actor, runId: string, questionId: string, expected?: QuestionRuntimeUpgrade): Promise<QuestionRuntimeUpgrade> {
  return lockQuestionRuntimeUpgradeImpl(tx, actor, runId, questionId, THREAD_MACHINE_SQL, expected)
}

export async function ensureThreadMachine(
  pool: Pool, actor: Actor, runId: string,
  provider: EnsureThreadMachineProvider = threadMachineProvider,
  desktop = threadDesktop,
  refreshRuntime = false,
): Promise<ThreadMachineActionResult> {
  return ensureThreadMachineImpl(
    pool, actor, runId, provider, desktop, refreshRuntime, THREAD_MACHINE_SQL, buildBootstrapPublishCommand,
    (sandboxId, leaseId, stagePortable) => recordThreadSandbox(pool, runId, sandboxId, leaseId, stagePortable),
    (sandboxId, operationId) => recordCancelledSandbox(pool, runId, sandboxId, operationId),
  )
}

export async function threadMachineAction(
  pool: Pool, actor: Actor, runId: string,
  action: 'pause' | 'resume' | 'end' | 'refresh_runtime',
  expectedFence?: ThreadMachineFence,
): Promise<ThreadMachineActionResult> {
  if (action === 'end') {
    const machine = await readOwnedThreadMachine(pool, actor, runId, true)
    const client = await connectForCommitEffects(pool)
    let committed: Awaited<ReturnType<typeof prepareEndThreadMachine>>
    try {
      await client.query('BEGIN')
      committed = await prepareEndThreadMachine(client, actor, runId, machine, expectedFence, THREAD_MACHINE_SQL)
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    if ('early' in committed) return committed.early
    // This is a terminal write outside the daemon completion path: finalize a
    // bound Factory task after commit. Flag-gated, idempotent, never throws.
    await afterRunEnded(actor.userId, runId)
    await finalizeEndedThreadMachine(pool, actor, runId, machine, committed)
    return { runId, state: 'ended' }
  }
  return threadMachineActionImpl(pool, actor, runId, action, THREAD_MACHINE_SQL, ensureThreadMachine, expectedFence)
}
