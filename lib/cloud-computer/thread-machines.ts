import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { alias } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { cloudStartupSpan, cloudStartupRunAttributes } from '@/lib/computer/startup-tracing'
import { e2bResourceAccount, e2bCreateAccount, bindE2BResource } from '@/lib/secrets/e2b-resource'
import { ComputerError } from '@/lib/computer/store'
import { connectComputer, connectRunningComputer, startDesktop, syncDesktopLease } from '@/lib/computer/e2b-provider'
import { cloudTemplateOrigin } from '@/lib/cloud-template-models'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { bootstrapOfficialInstance, isOfficialE2BTemplate, type RuntimeBudget } from '@/lib/computer/official-runtime'
import { createPrepaidE2B, e2bCreationTimeout, verifyE2BAllocation } from './e2b-compute-billing'
import type { Actor } from './subagents'
import { e2bApiOptions, isE2bSandboxGone, isTimestampLive, type InstantValue, type ThreadMachineActionResult } from './machine-types'
import { parkThreadMachine } from './thread-machine-park'
import { finalizeEndedThreadMachine, prepareEndThreadMachine, readOwnedThreadMachine } from './thread-machine-actions'
import { ensureThreadMachine } from './thread-machine-provision'

export { restoreThreadMachineFromSnapshot } from './thread-machine-snapshots'
export { parkThreadMachine } from './thread-machine-park'
export { acknowledgeQueuedThreadStop, retainThreadMachineForHandoff } from './thread-machine-actions'
export { lockQuestionRuntimeUpgrade } from './thread-machine-bootstrap'
export { ensureThreadMachine } from './thread-machine-provision'

export const COMPUTE_SECONDS_SQL = `"computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL`

export const revokeDeviceTokens = (client: Pick<PoolClient, 'query'>, deviceId: string | null) =>
  client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [deviceId])

export const lockPolicy = (client: Pick<PoolClient, 'query'>, workspaceId: string) =>
  client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${workspaceId}`])

// Load the native Cloudflare transport only for an explicitly sponsored machine.
export async function releaseOwnedCloudflareTaskMachine(...args: Parameters<typeof import('../eve/cloudflare-task-bridge').releaseOwnedCloudflareTaskMachine>) {
  return (await import('../eve/cloudflare-task-bridge')).releaseOwnedCloudflareTaskMachine(...args)
}

/** Resolve the account that allocated this owner's sandbox. */
export async function e2bSandboxOptions(ownerId: string, sandboxId: string) {
  return e2bApiOptions((await e2bResourceAccount(ownerId, 'sandbox', sandboxId)).apiKey)
}

/** The provider no longer has this sandbox (deleted, expired or killed outside Mikka). */
export const sandboxGone = isE2bSandboxGone

export class TaskComputeUnavailable extends ComputerError {
  readonly retryable = true
  constructor(readonly provider: 'cloudflare' | 'e2b', cause: unknown) {
    super(503, provider === 'cloudflare' ? 'Cloudflare task machine unavailable. Retry this run.' : 'E2B task machine unavailable. Retry this run.')
    this.cause = cause
  }
}

/** A failed wake must not destroy a task's retained filesystem and sessions. */
export class RetainedTaskMachineUnavailable extends ComputerError {
  constructor() { super(503, 'Retained task machine unavailable') }
}

/** A different Run of this Task holds the machine, not another worker for this Run. */
export class TaskMachineOccupied extends ComputerError {
  constructor() { super(409, 'Thread provisioning in progress') }
}

export const isUnclaimedQueuedRun = (run: { status: string; stopRequestedAt: InstantValue; leaseExpiresAt: InstantValue }, now = Date.now()) =>
  run.status === 'queued' && !run.stopRequestedAt && !isTimestampLive(run.leaseExpiresAt, now)

export const isUnclaimedNeverStartedRun = (run: { status: string; startedAt: InstantValue; sessionId: string | null; stopRequestedAt: InstantValue; leaseExpiresAt: InstantValue }, now = Date.now()) =>
  isUnclaimedQueuedRun(run, now) && !run.startedAt && !run.sessionId

export const applyTxBudget = async (client: Pick<PoolClient, 'query'>, budget?: RuntimeBudget) => {
  if (budget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${budget(5_000)}ms`])
}

export const budgetUntil = (deadline: number): RuntimeBudget => maximumMs => {
  const remaining = Math.min(maximumMs, deadline - Date.now())
  if (remaining <= 0) throw new ComputerError(503, 'Task runtime refresh timed out')
  return remaining
}

type FailedThreadStart = Readonly<{ userId: string; workspaceId: string; runId: string; leaseId: string }>
export type ThreadMachineFence = Readonly<{ epoch: number; sandboxId: string | null; requireClosedTask?: boolean; requireArchived?: boolean; suspendAfterStop?: boolean; revokeReview?: boolean }>

// Only this module can attest the lease that actually failed. Keep the proof
// off the original error: callers retain ComputerError semantics, and neither
// public error fields nor serialized/replayed errors can authorize cleanup.
const failedThreadStarts = new WeakMap<object, FailedThreadStart>()

export function threadMachineStartFailure(error: unknown): FailedThreadStart | null {
  return error && typeof error === 'object' ? failedThreadStarts.get(error) ?? null : null
}

export function recordFailedThreadStart(error: object, failure: FailedThreadStart) {
  failedThreadStarts.set(error, failure)
}

export const threadMachineArchiveProvider = { connectRunning: connectRunningComputer }

/** Provider calls of scoped thread operations; tests replace them, production uses E2B. */
export const threadMachineProvider: {
  prepareKill?: (ownerId: string, id: string) => Promise<(sandboxId: string) => Promise<void>>
  connect: (sandboxId: string, workspaceId: string, budget?: RuntimeBudget) => ReturnType<typeof connectComputer>
  create: (snapshotId: string, operationId: string, metadata: Record<string, string>, ownerId: string) => Promise<Sandbox>
  kill: (sandboxId: string, ownerId: string, use?: { teardown?: boolean }) => Promise<string | void>
} = {
  // Prepare the owner's key before a stop holds an APP client. The existing key
  // reader may itself need that pool (including legacy-key adoption).
  prepareKill: async (ownerId, id) => {
    const preparedOptions = await e2bSandboxOptions(ownerId, id)
    return async (sandboxId) => {
      if (sandboxId !== id) throw new ComputerError(409, 'Thread machine changed')
      await Sandbox.kill(sandboxId, preparedOptions)
    }
  },
  connect: (sandboxId, workspaceId, budget) => connectComputer(workspaceId, sandboxId, undefined, budget),
  create: async (snapshotId, operationId, metadata, ownerId) => {
    if (!cloudTemplateOrigin(snapshotId)) throw new ComputerError(409, 'Verified cloud template required')
    const attributes = metadata.runId ? cloudStartupRunAttributes(metadata.runId) : {}
    const account = await cloudStartupSpan('cloud.sandbox.credentials', attributes, () => e2bCreateAccount(ownerId, operationId))
    const timeoutMs = await e2bCreationTimeout(ownerId, account.scope, operationId, snapshotId, { workspaceId: metadata.workspaceId, runId: metadata.runId }, 15 * 60_000)
    const base = e2bApiOptions(account.apiKey)
    const sandbox = await createPrepaidE2B(ownerId, operationId, () => cloudStartupSpan('cloud.sandbox.create', attributes,
      () => withE2BErrors(ownerId, true, () => Sandbox.create(snapshotId, { ...base, retries: 0, idempotencyKey: operationId, timeoutMs,
        metadata, lifecycle: { onTimeout: 'pause', autoResume: false } }))))
    await verifyE2BAllocation(ownerId, operationId, sandbox.sandboxId, base)
    await bindE2BResource(ownerId, 'sandbox', sandbox.sandboxId, account.scope)
    if (isOfficialE2BTemplate(snapshotId)) await cloudStartupSpan('cloud.sandbox.bootstrap', attributes, () => bootstrapOfficialInstance(sandbox, snapshotId))
    return sandbox
  },
  /** `teardown`: the workspace is being deleted, so the sandbox may be shut down on the key that created it (e2bTeardownAccount); returns that key's name. */
  kill: async (sandboxId, ownerId, use = {}) => {
    if (!use.teardown) { await Sandbox.kill(sandboxId, await e2bSandboxOptions(ownerId, sandboxId)); return }
    const { e2bTeardownAccount } = await import('@/lib/secrets/e2b-resource')
    const account = await e2bTeardownAccount(ownerId, 'sandbox', sandboxId)
    await Sandbox.kill(sandboxId, e2bApiOptions(account.apiKey))
    return account.keyId
  },
}

export const threadDesktop = { startDesktop, syncDesktopLease }

export async function lockTaskMachine(tx: PoolClient, actor: Actor, issueId: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-task-machine:${actor.userId}:${actor.workspaceId}:${issueId}`])
}

// These queries bind m to the machine and r to its source run. Host lease
// recovery can write a terminal status without stopping a claimed native process.
const unconfirmedNativeExitSql = `((m.lifecycle->>'requiresNativeExit' IS NOT DISTINCT FROM 'true'
  OR r."stopRequestedAt" IS NOT NULL OR (r."stopReason"='device_lost'
    AND (r."startedAt" IS NOT NULL OR r."sessionId" IS NOT NULL OR r."deviceTokenId" IS NOT NULL)))
  IS TRUE AND r.report->'safePoint'->>'session' IS DISTINCT FROM 'exited')`

export const THREAD_MACHINE_SQL = {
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
} as const

export function buildBootstrapPublishCommand(handoff: string) {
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

/** Shared by the Fork queue transaction and the actual machine reservation. */
export async function assertTaskMachineAvailable(tx: PoolClient, actor: Actor, issueId: string, exceptRunId?: string) {
  const run = alias(agentRuns, 'r')
  const busy = await drizzle(tx).select({ found: sql`1` }).from(sql`thread_machines m`)
    .innerJoin(run, sql`${run.id}=m."runId" AND ${run.userId}=m."ownerId"`)
    .where(sql`m."issueId"=${issueId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."runId" IS DISTINCT FROM ${exceptRunId ?? null}::uuid
      AND (m.state IN ('starting','running','error') OR (m.state='paused' AND (${run.status} NOT IN ('succeeded','failed','stopped','cancelled')
        OR ${sql.raw(unconfirmedNativeExitSql)})))
      AND (m."sandboxId" IS NOT NULL OR m."workerLeaseUntil">now())`).limit(1)
  if (busy.length) throw new TaskMachineOccupied()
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
      committed = await prepareEndThreadMachine(client, actor, runId, machine, expectedFence)
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    if ('early' in committed) return committed.early
    // This is a terminal write outside the daemon completion path: finalize a
    // bound Factory task after commit. Flag-gated, idempotent, never throws.
    await afterRunEnded(actor.userId, runId)
    await finalizeEndedThreadMachine(pool, actor, runId, machine, committed)
    return { runId, state: 'ended' }
  }
  const machine = await readOwnedThreadMachine(pool, actor, runId, false)
  if (action === 'refresh_runtime') return ensureThreadMachine(pool, actor, runId, threadMachineProvider, threadDesktop, true)
  if (action === 'resume') return ensureThreadMachine(pool, actor, runId)
  if (!machine.sandboxId) throw new ComputerError(409, 'Thread machine has not started')
  await parkThreadMachine(pool, actor, runId, undefined, undefined, undefined, {
    ...expectedFence,
    epoch: expectedFence?.epoch ?? machine.epoch,
    sandboxId: expectedFence?.sandboxId ?? machine.sandboxId,
    revokeReview: true,
  })
  return { runId, state: 'paused' }
}
