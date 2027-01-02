import 'server-only'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { Sandbox } from 'e2b'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql, type SQL } from 'drizzle-orm'
import { agentRuns, issues, runCheckpoints } from '../db/schema'
import { attachThreadSandbox } from '../tenant-data/thread-bindings'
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
export { acknowledgeQueuedThreadStop } from './thread-machine-actions'
export { canReuseStandaloneMachine, retainThreadMachineForHandoff } from './thread-machine-handoff'
export { releaseStoppedRegistration, lockQuestionRuntimeUpgrade } from './thread-machine-bootstrap'
export { ensureThreadMachine, type ThreadMachineStartMode } from './thread-machine-provision'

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

export class FactoryHandoffClosed extends ComputerError {
  constructor(readonly retryAt?: number) { super(409, 'Factory handoff is no longer available') }
}

/** A different Run of this Task holds the machine, not another worker for this Run. */
class TaskMachineOccupied extends ComputerError {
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
export type ThreadMachineFence = Readonly<{ epoch: number; sandboxId: string | null; workerLeaseId?: string; requireClosedTask?: boolean; requireArchived?: boolean; suspendAfterStop?: boolean; revokeReview?: boolean }>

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

type QuestionSourceParams = {
  questionId: string; userId: string; runId: string; originRunId: string; originSessionId: string
  agentId: string; deviceId: string; deviceRepoId: string; workspaceId: string; botId: string
  issueId: string; snapshotId: string; refreshRuntime: boolean
}

const pgDialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(client: Pick<PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = pgDialect.sqlToQuery(statement)
  return client.query<T>(text, params)
}

export const THREAD_MACHINE_SQL = {
  unconfirmedNativeExitSql,
  restoreRun: (client: PoolClient, runId: string, userId: string, workspaceId: string) =>
    querySql<typeof agentRuns.$inferSelect & { workspaceId: string; repoPath: string; remoteUrl: string | null }>(client, sql`
      SELECT r.*,b."workspaceId",repo."repoPath",repo."remoteUrl"
      FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      WHERE r.id=${runId} AND r."userId"=${userId} AND b."workspaceId"=${workspaceId} FOR UPDATE OF r`),
  stopQueuedRun: (client: PoolClient, runId: string, userId: string) =>
    querySql<{ id: string }>(client, sql`
      UPDATE ${agentRuns} SET status='stopped',"finishedAt"=COALESCE("finishedAt",now()),"updatedAt"=now()
      WHERE id=${runId} AND "userId"=${userId} AND status='queued' RETURNING id`),
  lockQueuedStopRun: (client: PoolClient, runId: string, userId: string, workspaceId: string) =>
    querySql<typeof agentRuns.$inferSelect & { runtimeBotId: string }>(client, sql`
      SELECT r.*,b."botId" AS "runtimeBotId"
      FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      WHERE r.id=${runId} AND r."userId"=${userId} AND b."workspaceId"=${workspaceId} AND r."workspaceId"=b."workspaceId" FOR UPDATE OF r`),
  lockParkRun: (client: PoolClient, runId: string, userId: string) =>
    querySql<Omit<Pick<typeof agentRuns.$inferSelect, 'status' | 'leaseExpiresAt' | 'stopRequestedAt' | 'stopReason' | 'startedAt' | 'sessionId' | 'deviceTokenId' | 'pauseReason' | 'agentDefinition'>, never> & {
      report: { safePoint?: { session?: string } } | null
    }>(client, sql`
      SELECT status,"leaseExpiresAt","stopRequestedAt","stopReason","startedAt","sessionId","deviceTokenId","pauseReason",report,"agentDefinition"
      FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} FOR UPDATE`),
  activeReviewHold: (client: PoolClient, runId: string, ownerId: string, workspaceId: string, sandboxId: string, epoch: number, operationId: string) =>
    querySql<{ until: Date | null }>(client, sql`
      SELECT max(s."expiresAt") AS until FROM coding_review_sessions s
      JOIN ${issues} i ON i.id=s."taskId" WHERE s."runId"=${runId} AND s."ownerId"=${ownerId} AND s."workspaceId"=${workspaceId}
        AND s."sandboxId"=${sandboxId} AND s."machineEpoch"=${epoch} AND s."machineOperationId"=${operationId}
        AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
        AND i."ownershipState"='bound' AND i."workspaceId"=s."workspaceId"
        AND i.status NOT IN ('done','canceled','duplicate')
        AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL`),
  questionUpgradeDetails: (client: PoolClient, questionId: string, userId: string, taskId: string, attemptId: string, stage: string, candidateId: string | null, workspaceId: string, runId: string) =>
    querySql<Record<string, any>>(client, sql`
      SELECT to_jsonb(q) AS question,to_jsonb(r) AS run,to_jsonb(origin.*) AS origin,e."eventId",e.request,e.result
      FROM factory_questions q
      JOIN factory_attempts a ON a.id=${attemptId} AND a."taskId"=q."taskId" AND a.stage=${stage} AND a.status='running'
      JOIN ${agentRuns} r ON r.id=a."runId" AND r.id=q."continuationRunId" AND r."userId"=q."userId" AND r."issueId"=q."issueId"
      JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=${workspaceId}
      JOIN ${agentRuns} origin ON origin.id=q."originRunId" AND origin."userId"=q."userId" AND origin."issueId"=q."issueId"
      JOIN factory_events e ON e."taskId"=q."taskId" AND e.request->>'kind' IN ('question_resume','question_recover') AND e.result->>'continuationRunId'=r.id::text
      WHERE q.id=${questionId} AND q."userId"=${userId} AND q."taskId"=${taskId} AND q.stage=${stage} AND q.status='resuming'
        AND q."candidateId" IS NOT DISTINCT FROM ${candidateId}::uuid AND a."candidateId" IS NOT DISTINCT FROM ${candidateId}::uuid
        AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp()) AND q."answerId" IS NOT NULL
        AND r.id=${runId} AND r.status='queued' AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."stopRequestedAt" IS NULL
        AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=clock_timestamp())
        AND r."questionContinuation"->>'questionId'=q.id::text AND r."questionContinuation"->>'requireSessionResume'='true'
        AND r."questionContinuation"->>'originRunId'=origin.id::text AND r."questionContinuation"->>'originSessionId'=q."originSessionId"
        AND origin.status='stopped' AND origin."stopRequestedAt" IS NULL AND origin."sessionId"=q."originSessionId"
        AND origin."deviceId"=r."deviceId" AND origin."deviceRepoId"=r."deviceRepoId" AND origin."agentId"=r."agentId"
      FOR SHARE OF q,a,origin,e`),
  unclaimedQuestionTask: <T extends Record<string, unknown>>(client: PoolClient, runId: string, userId: string, workspaceId: string) =>
    querySql<T>(client, sql`
      SELECT t.* FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage='spec' AND a.status='blocked' AND a."candidateId" IS NULL
      JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
      JOIN factory_questions q ON q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
        AND q.id::text=r."questionContinuation"->>'questionId' AND q."continuationRunId"=r.id
      JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=t."userId"
      WHERE r.id=${runId} AND t."userId"=${userId} AND b."workspaceId"=${workspaceId}
        AND t.stage='spec' AND t.status='blocked' AND t."candidateId" IS NULL
        AND q.stage='spec' AND q.status='blocked' AND q."candidateId" IS NULL
        AND r.status='failed' AND r."sessionId" IS NULL AND r."startedAt" IS NULL
      FOR UPDATE OF t`),
  unclaimedQuestionDevice: (client: PoolClient, runId: string, ownerId: string) =>
    querySql(client, sql`
      SELECT 1 FROM devices d JOIN ${agentRuns} r ON r."deviceId"=d.id AND r."userId"=d."ownerId"
      WHERE r.id=${runId} AND d."ownerId"=${ownerId} AND d.kind='cloud' AND d.enabled=true FOR SHARE OF d`),
  ensureLookupRun: (client: Pick<Pool, 'query'>, runId: string, userId: string, workspaceId: string) =>
    querySql<typeof agentRuns.$inferSelect>(client, sql`
      SELECT r.* FROM ${agentRuns} r
      JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      WHERE r.id=${runId} AND r."userId"=${userId} AND b."workspaceId"=${workspaceId} AND r."workspaceId"=b."workspaceId"`),
  provisionRun: (client: PoolClient, refreshRuntime: boolean, runId: string, userId: string, workspaceId: string) =>
    querySql<typeof agentRuns.$inferSelect & {
      registrationStopRequestedAt?: string | null; runBaseBranch: string | null; runHarness: string | null
      workspaceId: string; runtimeBotId: string; repoPath: string; remoteUrl: string | null
      baseBranch: string | null; verifyCommand: string | null
    }>(client, sql`
      SELECT r.*${refreshRuntime ? sql`,r."stopRequestedAt"::text AS "registrationStopRequestedAt"` : sql``},
        r."baseBranch" AS "runBaseBranch",COALESCE(r."agentDefinition"->>'harness',agent.harness) AS "runHarness",
        b."workspaceId",b."botId" AS "runtimeBotId",repo."repoPath",repo."remoteUrl",repo."baseBranch",repo."verifyCommand"
      FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      LEFT JOIN agents agent ON agent.id=r."agentId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      JOIN cloud_machines m ON m."workspaceId"=b."workspaceId" AND m."ownerId"=b."ownerId"
      WHERE r.id=${runId} AND r."userId"=${userId} AND b."workspaceId"=${workspaceId} AND r."workspaceId"=b."workspaceId"
      FOR UPDATE OF r FOR SHARE OF repo`),
  questionSource: (client: PoolClient, p: QuestionSourceParams) =>
    querySql(client, sql`
      SELECT 1 FROM factory_questions q
      JOIN ${agentRuns} origin ON origin.id=q."originRunId" AND origin."userId"=q."userId" AND origin."issueId"=q."issueId"
      JOIN computer_run_bindings b ON b."runId"=origin.id AND b."ownerId"=origin."userId"
      JOIN thread_machines m ON m."runId"=origin.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
      WHERE q.id=${p.questionId} AND q."userId"=${p.userId} AND q."continuationRunId"=${p.runId}
        AND q.status=CASE WHEN ${p.refreshRuntime}::boolean THEN 'blocked' ELSE 'resuming' END
        AND q."originRunId"=${p.originRunId} AND q."originSessionId"=${p.originSessionId} AND origin."sessionId"=${p.originSessionId}
        AND origin.status='stopped' AND origin."agentId"=${p.agentId} AND origin."deviceId"=${p.deviceId} AND origin."deviceRepoId"=${p.deviceRepoId}
        AND b."workspaceId"=${p.workspaceId} AND b."botId"=${p.botId} AND m.state='ended' AND m."sandboxId" IS NULL
        AND m."deviceId"=${p.deviceId} AND m."repoId"=${p.deviceRepoId} AND m."issueId"=${p.issueId} AND m."snapshotId"=${p.snapshotId}
        AND (NOT ${p.refreshRuntime}::boolean OR EXISTS (SELECT 1 FROM factory_tasks t
          JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
          WHERE t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId" AND t.status='blocked'
            AND a."runId"=${p.runId} AND t."candidateId" IS NOT DISTINCT FROM q."candidateId"))
      FOR SHARE OF q,origin,b,m`),
  refreshIdleDevice: (client: PoolClient, deviceId: string, ownerId: string) =>
    querySql(client, sql`
      SELECT 1 FROM devices d WHERE d.id=${deviceId} AND d."ownerId"=${ownerId} AND d.kind='cloud' AND d.enabled=true
      AND NOT EXISTS(SELECT 1 FROM ${agentRuns} r WHERE r."deviceId"=d.id AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`),
  retainedIdleDevice: (client: PoolClient, deviceId: string | null, ownerId: string, runId: string) =>
    querySql(client, sql`
      SELECT 1 FROM devices d WHERE d.id=${deviceId} AND d."ownerId"=${ownerId} AND d.kind='cloud' AND d.enabled=true
      AND NOT EXISTS(SELECT 1 FROM ${agentRuns} active WHERE active."deviceId"=d.id AND active.id<>${runId}
        AND active.status NOT IN ('succeeded','failed','stopped','cancelled'))`),
  postConnectRun: (client: PoolClient, runId: string, userId: string) =>
    querySql<{ status: string; stopRequestedAt: Date | null }>(client, sql`
      SELECT status,"stopRequestedAt" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} FOR UPDATE`),
  lockRun: (client: PoolClient, runId: string, userId: string) =>
    querySql<typeof agentRuns.$inferSelect & { registrationStopRequestedAt?: string | null }>(client, sql`
      SELECT * FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} FOR UPDATE`),
  questionUpgradeFence: (client: PoolClient, runId: string, ownerId: string, workspaceId: string, sandboxId: string | null, deviceId: string | null, leaseId: string) =>
    querySql<{ runId: string }>(client, sql`
      UPDATE thread_machines m SET state=CASE WHEN state='running' THEN 'error' ELSE state END
      WHERE m."runId"=${runId} AND m."ownerId"=${ownerId} AND m."workspaceId"=${workspaceId} AND m."sandboxId"=${sandboxId} AND m."deviceId"=${deviceId}
        AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">now() AND m.state<>'ended'
        AND NOT EXISTS(SELECT 1 FROM ${agentRuns} active WHERE active."deviceId"=m."deviceId" AND active.id<>${runId}
          AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) RETURNING m."runId"`),
  maintenanceHeld: (client: PoolClient, runId: string, ownerId: string, workspaceId: string, sandboxId: string | null, deviceId: string | null, leaseId: string, upgradeRetainedRuntime: boolean, allowDisabledDevice: boolean) =>
    querySql(client, sql`
      SELECT 1 FROM thread_machines m JOIN devices d ON d.id=m."deviceId" AND d."ownerId"=m."ownerId" AND d.kind='cloud' AND (d.enabled=true OR ${allowDisabledDevice}::boolean)
      WHERE m."runId"=${runId} AND m."ownerId"=${ownerId} AND m."workspaceId"=${workspaceId} AND m."sandboxId"=${sandboxId} AND m."deviceId"=${deviceId}
        AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">now() AND m.state<>'ended'
        AND NOT EXISTS(SELECT 1 FROM ${agentRuns} active WHERE active."deviceId"=m."deviceId" AND active."userId"=m."ownerId"
          AND (NOT ${upgradeRetainedRuntime}::boolean OR active.id<>${runId}) AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) FOR UPDATE OF m`),
  maintenanceIdle: (client: Pick<Pool, 'query'>, runId: string, ownerId: string, workspaceId: string, sandboxId: string | null, leaseId: string, upgradeRetainedRuntime: boolean) =>
    querySql(client, sql`
      SELECT 1 FROM thread_machines m JOIN ${agentRuns} current ON current.id=m."runId" AND current."userId"=m."ownerId"
      WHERE m."runId"=${runId} AND m."ownerId"=${ownerId} AND m."workspaceId"=${workspaceId} AND m."sandboxId"=${sandboxId} AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">now() AND m.state<>'ended'
        AND (NOT ${upgradeRetainedRuntime}::boolean OR (current.status='queued' AND current."stopRequestedAt" IS NULL AND (current."leaseExpiresAt" IS NULL OR current."leaseExpiresAt"<=now())))
        AND NOT EXISTS(SELECT 1 FROM ${agentRuns} r WHERE r."deviceId"=m."deviceId" AND r."userId"=m."ownerId"
          AND (NOT ${upgradeRetainedRuntime}::boolean OR r.id<>${runId}) AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`),
  lockRunWithStop: (client: PoolClient, runId: string, userId: string) =>
    querySql<typeof agentRuns.$inferSelect & { registrationStopRequestedAt: string | null }>(client, sql`
      SELECT *,"stopRequestedAt"::text AS "registrationStopRequestedAt" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} FOR UPDATE`),
  updateQueuedRunBinding: (client: PoolClient, runId: string, deviceId: string, repoId: string, userId: string, definitionJson: string | null) =>
    querySql(client, sql`
      UPDATE ${agentRuns} SET "deviceId"=${deviceId},"deviceRepoId"=${repoId},"agentDefinition"=COALESCE(${definitionJson}::jsonb,"agentDefinition")
      WHERE id=${runId} AND "userId"=${userId} AND status='queued'`),
  lockEndIssue: (client: PoolClient, issueId: string) =>
    querySql<{ status: string; content: { attrs?: { mikka?: { deletedAt?: unknown } } } | null }>(client, sql`
      SELECT status,content FROM ${issues} WHERE id=${issueId} FOR SHARE`),
  endCheckpoint: (client: PoolClient, runId: string, userId: string) =>
    querySql<{ takenAt: Date | string; unavailableReason: string | null }>(client, sql`
      SELECT "takenAt","unavailableReason" FROM ${runCheckpoints} WHERE "runId"=${runId} AND "userId"=${userId}`),
  endStopRun: (client: PoolClient, runId: string, userId: string) =>
    querySql<{ id: string }>(client, sql`
      UPDATE ${agentRuns} SET status='stopped',"stopRequestedAt"=COALESCE("stopRequestedAt",now()),"finishedAt"=COALESCE("finishedAt",now())
      WHERE id=${runId} AND "userId"=${userId} AND status NOT IN ('succeeded','failed','stopped','cancelled') RETURNING id`),
} as const

/** Register only while this provisioning lease still owns a non-ended row. */
export async function recordThreadSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, leaseId: string, operationId: string, stagePortableWorkspace = false) {
  const recorded = await attachThreadSandbox(pool, runId, sandboxId, operationId, { leaseId, stagePortableWorkspace })
  if (recorded) taskActivityChanged(pool, runId)
  return recorded
}

export async function recordCancelledSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, operationId: string) {
  const recorded = await attachThreadSandbox(pool, runId, sandboxId, operationId, 'cancelled')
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
  await parkThreadMachine(pool, actor, runId, undefined, undefined, {
    ...expectedFence,
    epoch: expectedFence?.epoch ?? machine.epoch,
    sandboxId: expectedFence?.sandboxId ?? machine.sandboxId,
    revokeReview: true,
  })
  return { runId, state: 'paused' }
}
