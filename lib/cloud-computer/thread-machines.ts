import { anonymousStartupHint, firstAnonymousTask } from '../computer/anonymous-startup-hint'
import { runChanged } from '../live/panels'
import { connectForCommitEffects } from '../db/commit-effects'
import { DEVICE_REGISTRATION_CHANNEL, subscribeShared } from '../db/listen'
import { taskActivityChanged } from '../factory/activity-live'
import { jsonbSafeDoubleSql, jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import { recordCancelledThreadSessionEnd } from './thread-machine-sessions'
import { killSandboxWithRetry, killSandboxWithRetryDetailed, sandboxGone } from './sandbox-kill-custody'
export { sandboxGone } from './sandbox-kill-custody'
import { cloudStartupSpan, cloudStartupPhases, cloudStartupRunAttributes } from '@/lib/computer/startup-tracing'
import { captureTraceContext, withRunSpan } from '@/lib/tracing/context'
import { daemonTraceSettings } from '@/lib/tracing/config'
import 'server-only'
import { E2BKeyError } from '@/lib/secrets/flag'
import { admittedTaskCompute, allocatedTaskProvider, previousTaskComputeSource, taskMachineContinuationSource, taskWorkspaceArchiveSource } from './task-compute-provider'
import { createPrepaidE2B, e2bCanReplaceOperation, e2bCreationTimeout, settleE2BAwakeInterval, verifyE2BAllocation, e2bSnapshotFallbackSafe } from './e2b-compute-billing'
import { e2bResourceAccount, e2bCreateAccount, bindE2BResource } from '@/lib/secrets/e2b-resource'
import { runListChanged } from '../live/lists'
import { isCloudEdition } from '@/lib/edition'
import { rebindExecutionDevice, revalidateExecutionIdentity } from '../execution-identity'
import { botWorkspacePath, initializeBotWorkspace } from '@/lib/computer/bot-workspace'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { Sandbox } from 'e2b'
import { z } from 'zod'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { matchesRepositoryAdmission } from '@/lib/repository-admission'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { computerPermission } from '@/lib/computer/permission'
import { connectComputer, connectRunningComputer, installComputerRuntime, startDesktop, syncDesktopLease } from '@/lib/computer/e2b-provider'
import { CLOUD_WORKER_COMMAND, CLOUD_PRELOADER_WAKE_COMMAND, CLOUD_PRELOADER_WAKE_RECEIPT } from '@/lib/computer/worker-command'
import { cloudTemplateOrigin, cloudTemplateReference, threadMachineTemplateKind, type CloudTemplateKind } from '@/lib/cloud-template-models'
import { computerTemplate, sizedTaskTemplate, verifiedRuntimeTemplate, withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { bootstrapOfficialInstance, isOfficialE2BTemplate, stageOfficialWorkerRelease, switchOfficialWorkerRelease, runtimeCommandOptions, runtimeRequestOptions, type RuntimeBudget } from '@/lib/computer/official-runtime'
import type { Actor } from './subagents'
import { afterRunEnded, wakeThreadDelivery } from '@/lib/run-completion-effects'
import { standaloneRunBinding, standaloneRunBound } from '../tenant-data/thread-bindings'
import { deviceSessionOpenSql } from '../device-presence'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { afterDatabaseCommit } from '@/lib/db/commit-effects'
import { logThreadLifecycle } from './thread-lifecycle-log'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { credentialScrubCommand } from '@mikka/protocol/credential-globs'
import { threadLifecycleProvider, threadSnapshotName, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import { readWorkerTail, saveWorkerTail, workerCommand, logRuntimeRefreshFailure, type RuntimeRefreshPhase } from './thread-worker-logs'
import { fencedPublication, registrationCommand, quoteShell, REGISTRATION_WAITING, REGISTRATION_COMPLETE, REGISTRATION_LEGACY } from '@/lib/computer/registration-command'
import { openWorkerBootstrapBroker, type WorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import { finishThreadRegistration, prepareThreadRegistration } from './thread-registration'
import { hostedSnapshot } from './sponsored-task'
import { vercelPreviewProtectionBypass } from '../computer/preview-transport'
import { captureE2BTaskWorkspace, portableTaskArchiveEnabled, stageE2BTaskWorkspace } from './e2b-task-workspace-archive'
import { loadTaskWorkspaceArchive, prepareTaskWorkspaceArchive, publishTaskWorkspaceArchive, type TaskWorkspaceArchiveScope } from './task-workspace-archive-store'
import { withDatabaseClient } from '../db'

// Load the native Cloudflare transport only for an explicitly sponsored machine.
async function releaseOwnedCloudflareTaskMachine(...args:Parameters<typeof import('../eve/cloudflare-task-bridge').releaseOwnedCloudflareTaskMachine>) {
  return (await import('../eve/cloudflare-task-bridge')).releaseOwnedCloudflareTaskMachine(...args)
}
import { factoryEventId } from '../factory/event-id'
import { questionFingerprint } from '../factory/questions/contract'
import { unclaimedPlanQuestionContinuation } from '../factory/questions/execution-continuation'
import type { FactoryTask } from '../factory/store'
import { agentRuns, bots, issues, threads } from '../db/schema'
import { alias, PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { readEnv, runtimeEnv } from '@/lib/env/server'
/** Resolve the account that allocated this owner's sandbox. */
async function options(ownerId: string, sandboxId: string) {
  return { apiKey: (await e2bResourceAccount(ownerId, 'sandbox', sandboxId)).apiKey, proxy: readEnv('HTTPS_PROXY') ?? readEnv('https_proxy') }
}
/** Register only while this provisioning lease still owns a non-ended row. */
export async function recordThreadSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, leaseId: string, operationId: string, stagePortableWorkspace = false) {
  // The history INSERT checks its run FK. Acquire that parent lock before the
  // machine, matching park/ensure even when this is one autocommitted query.
  const statement = new PgDialect().sqlToQuery(sql`WITH parent AS MATERIALIZED (SELECT id FROM ${agentRuns} WHERE id=${runId} FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=${sandboxId},"runningSince"=COALESCE(m."runningSince",clock_timestamp()),"restoreStartedAt"=NULL,
      lifecycle=CASE WHEN ${stagePortableWorkspace}::boolean THEN (m.lifecycle-'portableWorkspaceRestore')||'{"portableWorkspaceRestorePending":true}'::jsonb
        WHEN m."sandboxId" IS DISTINCT FROM ${sandboxId} THEN m.lifecycle-'portableWorkspaceRestore'-'portableWorkspaceRestorePending'
        ELSE m.lifecycle END
    FROM parent WHERE m."runId"=parent.id AND m."workerLeaseId"=${leaseId} AND m."operationId"=${operationId} AND m.state<>'ended' RETURNING m."runId"`)
  const recorded = Boolean((await pool.query(statement.sql, statement.params)).rowCount)
  if (recorded) taskActivityChanged(pool, runId)
  return recorded
}
export async function recordCancelledSandbox(pool: Pick<Pool, 'query'>, runId: string, sandboxId: string, operationId: string) {
  // Discovery can recover a lost create and transfer the VM before create
  // returns. The old operation ID survives transfer, but its cleanup right does not.
  const statement = new PgDialect().sqlToQuery(sql`WITH parent AS MATERIALIZED (
      SELECT id,"userId","workspaceId" FROM ${agentRuns} WHERE id=${runId} FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=${sandboxId},"workerLeaseUntil"=NULL,"lifecycleAt"=now()
    FROM parent WHERE m."runId"=parent.id AND m."ownerId"=parent."userId" AND m."workspaceId"=parent."workspaceId"
      AND m.state='ended' AND m."operationId"=${operationId} AND m."sandboxId" IS NULL
      AND m.lifecycle->>'phase' IS DISTINCT FROM 'transferred' AND m.lifecycle->>'transferredAt' IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_machines custodian WHERE custodian."sandboxId"=${sandboxId})
    RETURNING m."runId"`)
  const recorded = Boolean((await pool.query(statement.sql, statement.params)).rowCount)
  if (recorded) taskActivityChanged(pool, runId)
  return recorded
}
/** A create that returns after its operation was superseded can never become
 * this thread's machine: a later operation uses a different idempotency key.
 * The row cannot own that sandbox, so custody moves to the existing durable
 * kill-retry queue before the best-effort provider kill. */
async function retireSupersededThreadSandbox(pool: Pool, actor: Actor, runId: string, operationId: string, sandboxId: string,
  provider: { kill: (sandboxId: string, ownerId: string, use?: { teardown?: boolean }) => Promise<unknown> }) {
  const current = (await pool.query<{ operationId: string }>(`SELECT "operationId" FROM thread_machines
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3`, [runId, actor.userId, actor.workspaceId])).rows[0]
  if (current?.operationId === operationId) return false
  await killSandboxWithRetry(pool, actor.userId, sandboxId, async (ownerId, id) => {
    const keyId = await provider.kill(id, ownerId, { teardown: true })
    return typeof keyId === 'string' ? keyId : undefined
  })
  return true
}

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

type FailedThreadStart = Readonly<{ userId: string; workspaceId: string; runId: string; leaseId: string }>
export type ThreadMachineFence = Readonly<{ epoch: number; sandboxId: string | null; workerLeaseId?: string; requireClosedTask?: boolean; requireArchived?: boolean; suspendAfterStop?: boolean; revokeReview?: boolean }>
// Only this module can attest the lease that actually failed. Keep the proof
// off the original error: callers retain ComputerError semantics, and neither
// public error fields nor serialized/replayed errors can authorize cleanup.
const failedThreadStarts = new WeakMap<object, FailedThreadStart>()
export function threadMachineStartFailure(error: unknown): FailedThreadStart | null {
  return error && typeof error === 'object' ? failedThreadStarts.get(error) ?? null : null
}

/**
 * Forgets a thread's lost sandbox so a new one is created for the same thread
 * (orchestration.md § 4): a new operation ID, the running interval closed.
 * With a lease, only that lease's row is reset.
 */
async function replaceGoneSandbox(query: Pick<Pool, 'query'>, runId: string, template: string, leaseId?: string) {
  const replaced = (await query.query(`UPDATE thread_machines SET "sandboxId"=NULL,"operationId"=$2,"snapshotId"=$4,"templateKind"=$5,state='starting',"restoreStartedAt"=NULL,
      "environmentSnapshotId"=NULL,
      lifecycle=(lifecycle-'creationProof'-'creationMissingAt')||CASE WHEN $6::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END,
      "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL
    WHERE "runId"=$1 AND state<>'ended' AND ($3::uuid IS NULL OR "workerLeaseId"=$3) RETURNING *`, [runId, randomUUID(), leaseId ?? null, template, cloudTemplateOrigin(template)?.kind ?? null, isCloudEdition()])).rows[0]
  if (replaced) taskActivityChanged(query, runId)
  return replaced
}

type ThreadSnapshotRow = {
  sandboxId: string; epoch: number; issueId: string | null
  snapshotState: string; snapshotOperationId: string | null; filesystemSnapshotId: string | null
}

/** An owner-created snapshot can be gone (retention, another key management
 * action) or invalid; only those answers justify falling back to the template.
 * A lost response must reconcile through the persisted operation instead. */
function snapshotUnusable(error: unknown) {
  if (sandboxGone(error)) return true
  const status = error && typeof error === 'object' ? (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode : undefined
  return status === 400
}

/** Delete snapshots this run superseded. A failure keeps the old reference so
 * account cleanup can retry it; a not-found result is already gone. */
async function releaseSupersededThreadSnapshots(client: Pick<PoolClient, 'query'>, actor: Actor, issueId: string | null,
  runId: string, keepSnapshotId: string) {
  if (!issueId) return
  const rows = (await client.query<{ runId: string; filesystemSnapshotId: string }>(`SELECT "runId","filesystemSnapshotId" FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "issueId"=$3 AND "runId"<>$4
      AND "filesystemSnapshotId" IS NOT NULL AND "filesystemSnapshotId"<>$5`, [actor.userId, actor.workspaceId, issueId, runId, keepSnapshotId])).rows
  for (const row of rows) {
    try {
      await threadLifecycleProvider.deleteSnapshot(row.filesystemSnapshotId, actor.userId)
      await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
        WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [row.runId, row.filesystemSnapshotId])
    } catch { /* account cleanup retries a superseded snapshot */ }
  }
}

/** Adopt one exact per-run image and supersede older task images. */
async function adoptThreadSnapshot(client: Pick<PoolClient, 'query'>, actor: Actor, runId: string, machine: ThreadSnapshotRow, snapshotId: string) {
  const updated = await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=$3,"snapshotTakenAt"=now(),"snapshotState"='ready'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState" IN ('none','creating') AND state<>'ended'
    RETURNING "runId"`, [runId, machine.epoch, snapshotId, machine.sandboxId])
  if (!updated.rowCount) return false
  await releaseSupersededThreadSnapshots(client, actor, machine.issueId, runId, snapshotId)
  return true
}

async function markThreadSnapshotFailed(client: Pick<PoolClient, 'query'>, runId: string, machine: ThreadSnapshotRow) {
  await client.query(`UPDATE thread_machines SET "snapshotState"='failed'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND "snapshotState" IN ('none','creating') AND state<>'ended'`,
  [runId, machine.epoch, machine.sandboxId])
}

/** A snapshot whose create response was lost may exist under this run's exact
 * name. One match is adopted, zero or several are a recorded failure; a failed
 * listing leaves `creating` so a later pass reconciles instead of taking a
 * second snapshot. DB state, never provider metadata, remains the source. */
async function reconcileCreatingSnapshot(client: Pick<PoolClient, 'query'>, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  let found
  try { found = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)) }
  catch { return false }
  if (found.length === 1) return adoptThreadSnapshot(client, actor, runId, machine, found[0].snapshotId)
  await markThreadSnapshotFailed(client, runId, machine)
  return true
}

/** Retirement is the end of the task's VM and its snapshots. A snapshot still
 * referenced by another row of the same task is kept for that row; otherwise
 * an acknowledged delete clears this row. A failed delete keeps the reference
 * so account cleanup can retry it. */
async function releaseEndedThreadSnapshot(pool: Pool, actor: Actor, runId: string, snapshotId: string) {
  const shared = await pool.query(`SELECT 1 FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "filesystemSnapshotId"=$3 AND "runId"<>$4 LIMIT 1`,
  [actor.userId, actor.workspaceId, snapshotId, runId])
  if (!shared.rowCount) {
    try { await threadLifecycleProvider.deleteSnapshot(snapshotId, actor.userId) }
    catch { return }
  }
  await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "filesystemSnapshotId"=$4`,
  [runId, actor.userId, actor.workspaceId, snapshotId])
}

/** Snapshot the task's filesystem only after its native process exited and the
 * credential paths are removed. A failure never fails the pause: the next run
 * takes a new snapshot. `creating` is persisted before provider I/O so a lost
 * ACK is reconciled, not repeated. */
async function takeThreadSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  if (machine.snapshotState === 'creating') { await reconcileCreatingSnapshot(client, actor, runId, machine); return }
  if (machine.snapshotState !== 'none' && machine.snapshotState !== 'failed') return
  // A park transaction can roll back after the provider created the image
  // (a pause failure). The exact per-run name recovers that image instead of
  // taking a second one. A failed listing proceeds; storage cannot block pause.
  if (machine.snapshotState === 'none') {
    const existing = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)).catch(() => null)
    if (existing) {
      if (existing.length === 1) { await adoptThreadSnapshot(client, actor, runId, machine, existing[0].snapshotId); return }
      if (existing.length > 1) { await markThreadSnapshotFailed(client, runId, machine); return }
    }
  }
  // Connecting would resume a provider-paused VM. Leave the snapshot to the
  // next run, which resumes it and parks again.
  const observed = await threadLifecycleProvider.info(machine.sandboxId, actor.userId).catch(() => null)
  if (!observed || observed.state !== 'running') return
  try {
    const sandbox = await threadMachineArchiveProvider.connectRunning(actor.userId, machine.sandboxId, client)
    const scrubbed = await sandbox.commands.run(credentialScrubCommand(), { user: 'root', timeoutMs: 20_000 })
    if (scrubbed.exitCode !== 0) throw new Error('Thread credential scrub failed')
  } catch {
    // Never snapshot a filesystem that may still hold a credential.
    await markThreadSnapshotFailed(client, runId, machine)
    return
  }
  const operationId = randomUUID()
  const staleSnapshotId = machine.filesystemSnapshotId
  const intent = await client.query(`UPDATE thread_machines SET "snapshotOperationId"=$3,"snapshotState"='creating'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState" IN ('none','failed') AND state<>'ended' RETURNING "runId"`,
  [runId, machine.epoch, operationId, machine.sandboxId])
  if (!intent.rowCount) return
  try {
    const created = await threadLifecycleProvider.createSnapshot(machine.sandboxId, actor.userId, threadSnapshotName(runId))
    const updated = await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=$3,"snapshotTakenAt"=now(),"snapshotState"='ready'
      WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotOperationId"=$5 AND state<>'ended' RETURNING "runId"`,
    [runId, machine.epoch, created.snapshotId, machine.sandboxId, operationId])
    if (updated.rowCount) {
      // A stale image from before a restore is replaced by this newer one.
      if (staleSnapshotId && staleSnapshotId !== created.snapshotId) {
        try { await threadLifecycleProvider.deleteSnapshot(staleSnapshotId, actor.userId) } catch { /* no newer authority remains */ }
      }
      await releaseSupersededThreadSnapshots(client, actor, machine.issueId, runId, created.snapshotId)
    }
  } catch {
    await reconcileCreatingSnapshot(client, actor, runId, machine)
  }
}

/** Record an unusable snapshot and delete it best-effort, then let the caller
 * rebuild from the official template. The row keeps `unavailable` so no later
 * wake retries a snapshot E2B already rejected. */
async function releaseUnusableSnapshot(pool: Pool, actor: Actor, runId: string, epoch: number, operationId: string) {
  const row = (await pool.query<{ filesystemSnapshotId: string | null }>(`UPDATE thread_machines SET "snapshotState"='unavailable',"restoreStartedAt"=NULL
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5 AND state='restore'
    RETURNING "filesystemSnapshotId"`, [runId, actor.userId, actor.workspaceId, epoch, operationId])).rows[0]
  if (!row?.filesystemSnapshotId) return
  try {
    await threadLifecycleProvider.deleteSnapshot(row.filesystemSnapshotId, actor.userId)
    await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL
      WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [runId, row.filesystemSnapshotId])
  } catch { /* account cleanup retries an unusable snapshot */ }
}

/** One transition into `restore`: epoch + operation fence, the same task,
 * owner, workspace, repository and template kind, and a queued unstopped run.
 * Returns null when any guard no longer holds; the caller may then fall back
 * to the official template. A snapshot never crosses tasks. */
export async function restoreThreadMachineFromSnapshot(pool: Pool, actor: Actor, runId: string, leaseId: string,
  expected: { sandboxId: string | null; kind?: string | null }, template: string, provider: Pick<typeof threadMachineProvider, 'create'>) {
  const client = await connectForCommitEffects(pool)
  let transition: Record<string, any> | undefined
  try {
    await client.query('BEGIN')
    const run = (await client.query(`SELECT r.*,b."workspaceId",repo."repoPath",repo."remoteUrl"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 FOR UPDATE OF r`, [runId, actor.userId, actor.workspaceId])).rows[0]
    const machine = (await client.query('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
    const machineRepo = machine?.repoId
      ? (await client.query('SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2', [machine.repoId, actor.userId])).rows[0]
      : null
    const kind = expected.kind ?? cloudTemplateOrigin(template)?.kind ?? template
    const eligible = Boolean(run && machine && machine.state !== 'ended' && machine.workerLeaseId === leaseId &&
      machine.snapshotState === 'ready' && typeof machine.filesystemSnapshotId === 'string' && machine.filesystemSnapshotId &&
      threadSnapshotsEnabled() && run.status === 'queued' && !run.stopRequestedAt &&
      (!run.leaseExpiresAt || new Date(run.leaseExpiresAt).getTime() <= Date.now()) &&
      machine.sandboxId === expected.sandboxId && (machine.issueId ?? null) === (run.issueId ?? null) &&
      threadMachineTemplateKind(machine) === kind && machineRepo &&
      machineRepo.repoPath === run.repoPath && machineRepo.remoteUrl === run.remoteUrl)
    if (!eligible) { await client.query('COMMIT'); return null }
    transition = (await client.query(`UPDATE thread_machines SET state='restore',epoch=epoch+1,"sandboxId"=NULL,"operationId"=$4,
        "workerLeaseId"=$5,"workerLeaseUntil"=now()+interval '15 minutes',"restoreStartedAt"=now(),"lifecycleAt"=now()+interval '2 minutes',
        "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
        lifecycle=(lifecycle-'pausedAt'-'creationProof'-'creationMissingAt')||jsonb_build_object('phase','restore_requested','owner','run-recovery','failures',0)
          ||CASE WHEN $8::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "workerLeaseId"=$5 AND state<>'ended'
        AND "sandboxId" IS NOT DISTINCT FROM $6::text AND "snapshotState"='ready' AND "filesystemSnapshotId"=$7
      RETURNING *`, [runId, actor.userId, actor.workspaceId, randomUUID(), leaseId, expected.sandboxId, machine.filesystemSnapshotId, isCloudEdition()])).rows[0]
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  if (!transition) return null
  const metadata = { application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: transition.operationId }
  try {
    const sandbox = await threadLifecycleProvider.createFromSnapshot(transition.filesystemSnapshotId, transition.operationId, metadata, actor.userId)
    return { sandbox, machine: transition }
  } catch (error) {
    // Missing geometry is an unresolved historical snapshot, not a provider
    // refusal. Preserve its filesystem and stop before replacing its checkout.
    if (!snapshotUnusable(error)) throw error
    if (!await e2bSnapshotFallbackSafe(pool, actor.userId, transition.operationId)) throw error
    await releaseUnusableSnapshot(pool, actor, runId, transition.epoch, transition.operationId)
    const replaced = await replaceGoneSandbox(pool, runId, template, leaseId)
    // error-cause: the unusable snapshot is already recorded; this new error reports that the lease moved away
    if (!replaced) throw new ComputerError(409, 'Thread provisioning cancelled')
    const fallback = { application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: replaced.operationId }
    const sandbox = await provider.create(replaced.snapshotId, replaced.operationId, fallback, actor.userId)
    return { sandbox, machine: replaced }
  }
}

// Prepare the owner's key before a stop holds an APP client. The existing key
// reader may itself need that pool (including legacy-key adoption).
const threadMachineStopPreparation: { prepareKill?: (ownerId: string, id: string) => Promise<(sandboxId: string) => Promise<void>> } = {
  prepareKill: async (ownerId, id) => {
    const preparedOptions = await options(ownerId, id)
    return async (sandboxId) => {
      if (sandboxId !== id) throw new ComputerError(409, 'Thread machine changed')
      await Sandbox.kill(sandboxId, preparedOptions)
    }
  },
}
export const threadMachineArchiveProvider = { connectRunning: connectRunningComputer }

/** Provider calls of scoped thread operations; tests replace them, production uses E2B. */
export const threadMachineProvider = {
  ...threadMachineStopPreparation,
  connect: (sandboxId: string, workspaceId: string, budget?: RuntimeBudget) => connectComputer(workspaceId, sandboxId, undefined, budget),
  create: async (snapshotId: string, operationId: string, metadata: Record<string, string>, ownerId: string) => {
    if (!verifiedRuntimeTemplate(snapshotId)) throw new ComputerError(409, 'Verified cloud template required')
    const attributes = metadata.runId ? cloudStartupRunAttributes(metadata.runId) : {}
    const account = await cloudStartupSpan('cloud.sandbox.credentials', attributes, () => e2bCreateAccount(ownerId, operationId))
    const timeoutMs = await e2bCreationTimeout(ownerId, account.scope, operationId, snapshotId, { workspaceId: metadata.workspaceId, runId: metadata.runId }, 15 * 60_000)
    const base = { apiKey: account.apiKey, proxy: readEnv('HTTPS_PROXY') ?? readEnv('https_proxy') }
    const sandbox = await createPrepaidE2B(ownerId, operationId, () => cloudStartupSpan('cloud.sandbox.create', attributes,
      () => withE2BErrors(ownerId, true, () => Sandbox.create(cloudTemplateReference(snapshotId), { ...base, retries: 0, idempotencyKey: operationId, timeoutMs,
        metadata, lifecycle: { onTimeout: 'pause', autoResume: false } }))))
    await verifyE2BAllocation(ownerId, operationId, sandbox.sandboxId, base)
    await bindE2BResource(ownerId, 'sandbox', sandbox.sandboxId, account.scope)
    if (isOfficialE2BTemplate(snapshotId)) await cloudStartupSpan('cloud.sandbox.bootstrap', attributes, () => bootstrapOfficialInstance(sandbox, snapshotId))
    return sandbox
  },
  /** `teardown`: the workspace is being deleted, so the sandbox may be shut down on the key that created it (e2bTeardownAccount); returns that key's name. */
  kill: async (sandboxId: string, ownerId: string, use: { teardown?: boolean } = {}): Promise<string | void> => {
    if (!use.teardown) { await Sandbox.kill(sandboxId, await options(ownerId, sandboxId)); return }
    const { e2bTeardownAccount } = await import('@/lib/secrets/e2b-resource')
    const account = await e2bTeardownAccount(ownerId, 'sandbox', sandboxId)
    const killOptions = { apiKey: account.apiKey, proxy: readEnv('HTTPS_PROXY') ?? readEnv('https_proxy') }
    await Sandbox.kill(sandboxId, killOptions)
    return account.keyId
  },
}

/**
 * A queued run whose stop was requested while it has a machine binding (stopOwnedRun leaves
 * those to the machine lifecycle) ends here instead of provisioning. The caller is inside
 * BEGIN and holds the agent_runs row lock. Same writes as the 'end' action: run 'stopped',
 * machine 'ended' (sandboxId kept so a failed kill stays retryable; a lease another worker
 * still holds keeps workerLeaseUntil so that worker cleans up its own sandbox). Commits and
 * returns the sandbox to kill, if any.
 */
async function endStopRequestedRun(client: PoolClient, actor: Actor, runId: string, confirmedKilledSandboxId?: string, retain = false) {
  const m = (await client.query('SELECT "sandboxId","deviceId","workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
  const pending = Boolean(m && !m.sandboxId && (m.workerLeaseId || m.workerLeaseUntil))
  const stopped = await client.query(`UPDATE agent_runs SET status='stopped',"finishedAt"=COALESCE("finishedAt",now()),"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND status='queued' RETURNING id`, [runId, actor.userId])
  if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
  if (retain) {
    // No native process existed for this attempt. Keep the transferred
    // filesystem and schedule normal parking without forging a daemon exit.
    // This attempt's unpublished registration credential must not survive it,
    // while the device itself remains the Thread's retained machine.
    await client.query(`UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=now(),
      lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||'{"stoppedBeforeClaim":true}'::jsonb
      WHERE "runId"=$1`, [runId])
    if (m?.deviceId) await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [m.deviceId])
    armDueTimerAfterCommit(client, 'run-recovery')
    await client.query('COMMIT')
    return null
  }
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

// A fresh allocation can fail after recording the sandbox but before binding
// the dedicated device. The run still points at its coordinator in this window.
function unboundAllocation(actor: Actor, runId: string) {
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

/** Shared by explicit Stop and a queued wake that observes Stop before any
 * provider work. A never-claimed continuation may still own its task's native
 * history, so checking only the current run's status is not enough to kill. */
async function canAcknowledgeQueuedThreadStop(client: PoolClient, actor: Actor, run: Record<string, any>, machine: Record<string, any> | undefined) {
  if (run.workspaceId !== actor.workspaceId || run.status !== 'queued' || !run.stopRequestedAt || run.startedAt != null || run.sessionId != null ||
    run.deviceTokenId != null || run.leaseExpiresAt != null || run.worktreePath != null || run.questionContinuation != null) return false
  const legacyMachine = machine?.issueId === null
  if (machine && (machine.runId !== run.id || machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
    machine.state === 'ended' || machine.botId !== run.runtimeBotId || (!legacyMachine && machine.issueId !== run.issueId) ||
    machine.workerLeaseId || (machine.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime() > Date.now()) ||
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
  const statement = new PgDialect().sqlToQuery(sql`SELECT 1 FROM byos_native_runs WHERE "runId"=${run.id}
    UNION ALL SELECT 1 FROM ${agentRuns} source WHERE source.id<>${run.id}
      AND (${legacyMachine}::boolean OR (source."userId"=${actor.userId} AND source."issueId" IS NOT DISTINCT FROM ${run.issueId}::uuid))
      AND source."deviceId"=${machine?.deviceId ?? null} AND (source."sessionId" IS NOT NULL OR source."startedAt" IS NOT NULL
        OR source."deviceTokenId" IS NOT NULL OR source."worktreePath" IS NOT NULL OR EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=source.id))
    LIMIT 1`)
  const native = await client.query(statement.sql, statement.params)
  return native.rowCount === 0
}

/** A rejected first claim may leave no daemon journal or lifecycle to acknowledge
 * Stop. This host path handles only a bound, never-claimed run without native
 * continuity. Its frozen Profile and retry lineage are not proof of a claim.
 * Keep the original queued binding on an uncertain kill, so ordinary Stop can
 * retry; only a confirmed kill (including provider not-found) commits the end. */
export async function acknowledgeQueuedThreadStop(pool: Pool, actor: Actor, runId: string, provider: Pick<typeof threadMachineProvider, 'kill' | 'prepareKill'> = threadMachineProvider): Promise<boolean> {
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
    const run = (await client.query(`SELECT r.*,b."botId" AS "runtimeBotId"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId" FOR UPDATE OF r`, [runId, actor.userId, actor.workspaceId])).rows[0]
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
    if (machine.snapshotId === hostedSnapshot && sponsored) await releaseOwnedCloudflareTaskMachine(client,actor,runId,machine.operationId)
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

// Only the original machine may carry an acknowledged prelaunch cancellation
// forward. This receipt never proves a checkpoint or permits a new placement.
function cancelledBeforeLaunch(alias: 'p' | 'r') {
  const run = sql.identifier(alias)
  const point = sql`${run}.report->'safePoint'`
  return sql`${run}.status='cancelled' AND ${run}."stopReason"='cancelled'
    AND ${run}."stopRequestedAt" IS NOT NULL AND ${run}."leaseExpiresAt" IS NULL
    AND ${run}."startedAt" IS NOT NULL AND ${run}."deviceTokenId" IS NOT NULL
    AND ${run}."sessionId" IS NULL AND ${run}."issueId" IS NULL AND ${run}."botId" IS NULL
    AND ${point}->>'session'='not_started' AND ${point}->>'checkpoint'='unavailable'
    AND ${point}->>'observedAt' IS NOT NULL AND NOT (${point} ? 'checkpointTakenAt')
    AND (${point}->>'workspace'='ready' OR (${point}->>'workspace'='absent' AND ${run}."worktreePath" IS NULL))`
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
async function isTransferredStandaloneMachine(client: PoolClient, actor: Actor, runId: string) {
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

// These queries bind m to the machine and r to its source run. Host lease
// recovery can write a terminal status without stopping a claimed native process.
const unconfirmedNativeExitSql = `((m.lifecycle->>'requiresNativeExit' IS NOT DISTINCT FROM 'true'
  OR r."stopRequestedAt" IS NOT NULL OR (r."stopReason"='device_lost'
    AND (r."startedAt" IS NOT NULL OR r."sessionId" IS NOT NULL OR r."deviceTokenId" IS NOT NULL)))
  IS TRUE AND r.report->'safePoint'->>'session' IS DISTINCT FROM 'exited')`

export async function lockTaskMachine(tx: PoolClient, actor: Actor, issueId: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-task-machine:${actor.userId}:${actor.workspaceId}:${issueId}`])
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

/**
 * One task, one sandbox (Alex, 2026-11-01: 「任务跟沙箱机器应该是强绑定。不能一个任务用完之后，
 * 另外一个任务接着去用，这是不允许的。」). A new run of a task takes over the task's
 * own paused sandbox: same owner, workspace, task and repository, and the run
 * that left it has ended. The machine belongs to the task, not to a bot: a
 * follow-up the person sends to another bot on the same task still gets it. The old row ends without a kill and gives up the
 * sandbox; the new row resumes it, so the worktree, the agent's sessions and
 * the worker survive. No other task's machine can match. Caller holds BEGIN
 * and the new run's lock.
 */
async function adoptTaskMachine(client: PoolClient, actor: Actor, runId: string, run: { issueId: string; runtimeBotId: string; repoPath: string; remoteUrl: string | null; thread_id: string | null; continuesRunId: string | null }, templateKind: CloudTemplateKind) {
  // The Task still owns occupancy, but a durable continuation owns only its
  // own Thread's worktree. Legacy Task-scoped admissions keep their old lookup.
  const sameThread = taskMachineContinuationSource(sql`${run.continuesRunId}`, sql`${run.thread_id}`)
  const db = drizzle(client)
  // New-run admission revokes the previous run's review capability. Its VM
  // cannot change hands until the root gateways close PTY/HTTP/WS and ACK.
  const pendingReview = await client.query(`SELECT 1 FROM coding_review_sessions s
    WHERE s."taskId"=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3 AND s."runId"<>$4 LIMIT 1`,
  [run.issueId, actor.userId, actor.workspaceId, runId])
  if (pendingReview.rowCount) throw new RetainedTaskMachineUnavailable()
  // The run's bot runtime is recorded on the new row; the old row's bot does not have to match.
  // A repository task's machine holds only its harness's CLI. Keep the same
  // harness's VM across additive releases; its private worker upgrades below.
  // A person can continue immediately after the terminal receipt, before the
  // lifecycle parks the VM. Use the same locked handoff as adjacent stages;
  // a terminal status without native exit never authorizes this transfer.
  const { rows: [running] } = await db.execute<{ runId: string }>(sql`SELECT m."runId" FROM thread_machines m
    JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
    WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m."issueId"=${run.issueId} AND m."runId"<>${runId} AND ${sameThread}
      AND m.state='running' AND m."sandboxId" IS NOT NULL
    ORDER BY m."lastActiveAt" DESC LIMIT 1`)
  if (running) await retainThreadMachineForHandoffLocked(client, actor, running.runId, runId)
  const { rows: [previous] } = await db.execute<{
    runId: string; state: 'paused' | 'running'; epoch: number; issueId: string | null; snapshotId: string; templateKind: string | null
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
      AND NOT ${sql.raw(unconfirmedNativeExitSql)}
      AND repo."repoPath"=${run.repoPath} AND repo."remoteUrl" IS NOT DISTINCT FROM ${run.remoteUrl}
      AND (${templateKind}::text IS NULL OR m."templateKind"=${templateKind} OR (m."templateKind" IS NULL AND m."snapshotId"=${templateKind}))
    ORDER BY m."lastActiveAt" DESC LIMIT 1 FOR UPDATE OF m`)
  if (!previous) {
    const busy = await client.query(`SELECT 1 FROM thread_machines m JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."ownerId"
      JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
      WHERE m."snapshotId"<>'cloudflare-task-v1' AND m."ownerId"=$1 AND m."workspaceId"=$2 AND m."issueId"=$3 AND m."runId"<>$4 AND m.state='paused'
        AND m."sandboxId" IS NOT NULL AND (m."workerLeaseUntil">now() OR r.status NOT IN ('succeeded','failed','stopped','cancelled')
          OR ${unconfirmedNativeExitSql})
        AND repo."repoPath"=$5 AND repo."remoteUrl" IS NOT DISTINCT FROM $6
        AND ($7::text IS NULL OR m."templateKind"=$7 OR (m."templateKind" IS NULL AND m."snapshotId"=$7)) LIMIT 1`,[actor.userId,actor.workspaceId,run.issueId,runId,run.repoPath,run.remoteUrl,templateKind])
    if (busy.rowCount) throw new ComputerError(409,'Task runtime maintenance in progress')
    return null
  }
  return transferMachine(client, actor, runId, run, previous)
}

type TransferMachine = ThreadSnapshotRow & {
  runId: string; deviceId: string; repoId: string; state: string; snapshotId: string; snapshotTakenAt: Date | null
}

type StandaloneReuse = 'quota' | 'lease_lost' | 'followup'

/** Check the retained machine before queueing, then repeat under write locks
 * with the exact persisted successor before moving custody. A quota fallback
 * may change its model credential, never its placement or harness. */
async function standaloneMachineSource(client: Pick<PoolClient, 'query'>, actor: Actor, sourceId: string,
  request: StandaloneReuse | { runId: string; botId: string; stopping?: boolean }) {
  const { jsonbSafeDouble } = await import('../primitives/jsonb-predicates')
  const { LEASED_RUN_STATUSES } = await import('../run-retry')
  const terminal = sql`r.status IN ('succeeded','failed','stopped','cancelled')`
  const lost = sql`r.status='failed' AND r."stopReason"='device_lost'`
  const exhausted = sql`r.status='failed' AND r."stopReason" IN ('quota_exhausted','provider_failure')`
  const exited = sql`r.report->'safePoint'->>'session'='exited'`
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
        AND n."issueId" IS NULL AND n."botId" IS NULL AND n."deletedAt" IS NULL
        AND ((n."continuesRunId"=r.id AND n."retryOf" IS NULL AND ${sameModel})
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
    AND r."leaseExpiresAt" IS NULL AND ${exited} AND m."workerLeaseId" IS NULL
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
      AND ${eligible} AND r.kind='implement' AND r."parentRunId" IS NULL AND r."threadRelation" IS NULL
      AND t.kind='work' AND t.issue_id IS NULL AND t.bot_id IS NULL AND t.archived_at IS NULL
      AND r."issueId" IS NULL AND r."botId" IS NULL AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
      AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=now())
      AND m."issueId" IS NULL AND m."snapshotId"<>${hostedSnapshot}
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now())
      AND (COALESCE(${jsonbSafeDouble(sql`m.lifecycle`, 'reconcileUntil')},0)<=extract(epoch FROM clock_timestamp())*1000
        OR (${completedTurn}))
      AND ((${restart}) OR (d."removedAt" IS NULL AND m."sandboxId" IS NOT NULL
        AND m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
        AND (m.state='paused' OR (m.state='running' AND COALESCE(m.lifecycle->>'phase','') IN ('','created','resumed','active'))
          OR ((${completedTurn}) AND m.lifecycle->>'phase'='pause_requested')
          OR (m.state='error' AND ${retained}))
        AND ((${retained}) OR (${explicit} AND ${cancelledBeforeLaunch('r')})
          OR (${exited} OR (m.state='paused' AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL))
          AND NOT ${sql.raw(unconfirmedNativeExitSql)})))
      AND NOT EXISTS (SELECT 1 FROM coding_review_sessions s WHERE s."runId"=r.id)
    ${typeof request === 'object' ? sql`FOR UPDATE OF r,m` : sql`FOR SHARE OF r,m`} FOR SHARE OF t,c,b,d,repo`)
  const { rows: [previous] } = await client.query<TransferMachine & { remoteUrl: string | null; harness: string }>(
    statement.sql, statement.params)
  if (!previous || (previous.harness !== 'claude_code' && previous.harness !== 'codex')) return null
  if (previous.state === 'ended') return previous
  const kind = previous.remoteUrl ? previous.harness === 'claude_code' ? 'claude' : 'codex' : 'desktop'
  return threadMachineTemplateKind(previous) === kind ? previous : null
}

export async function canReuseStandaloneMachine(client: Pick<PoolClient, 'query'>, actor: Actor, sourceId: string, mode: StandaloneReuse) {
  return Boolean(await standaloneMachineSource(client, actor, sourceId, mode))
}

async function adoptStandaloneMachine(client: PoolClient, actor: Actor, runId: string, botId: string, sourceId: string) {
  const previous = await standaloneMachineSource(client, actor, sourceId, { runId, botId })
  if (!previous) throw new RetainedTaskMachineUnavailable()
  if (previous.state === 'ended') return null
  return transferStandaloneMachine(client, actor, runId, botId, previous)
}

async function transferStandaloneMachine(client: PoolClient, actor: Actor, runId: string, botId: string, previous: TransferMachine) {
  await client.query('UPDATE device_tokens SET "revokedAt"=now() WHERE "boundDeviceId"=$1 AND "userId"=$2 AND "revokedAt" IS NULL',
    [previous.deviceId, actor.userId])
  return transferMachine(client, actor, runId, { issueId: null, runtimeBotId: botId }, previous)
}

async function transferMachine(client: PoolClient, actor: Actor, runId: string,
  run: { issueId: string | null; runtimeBotId: string }, previous: TransferMachine) {
  const { rows: [transfer] } = await client.query<{ transferredAt: string }>(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"sandboxId"=NULL,"lifecycleAt"=NULL,
    "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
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

/** An already admitted next run gets a short transfer window.
 * The daemon must have closed the native session first; a status string alone
 * never authorizes moving a still executing VM. */
async function retainThreadMachineForHandoffLocked(client: PoolClient, actor: Actor, runId: string, nextRunId: string): Promise<boolean> {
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
    const { rows: [placement] } = await client.query(`SELECT source."repoPath" AS "sourcePath",source."remoteUrl" AS "sourceRemote",
      target."repoPath" AS "targetPath",target."remoteUrl" AS "targetRemote",COALESCE(n."agentDefinition"->>'harness',a.harness) AS harness,
      n."agentDefinition" AS "agentDefinition",n."threadRelation"
      FROM agent_runs n JOIN agents a ON a.id=n."agentId" AND a."userId"=n."userId"
      JOIN device_repos target ON target.id=n."deviceRepoId" AND target."userId"=n."userId"
      JOIN device_repos source ON source.id=$3 AND source."userId"=n."userId"
      WHERE n.id=$1 AND n."userId"=$2`, [nextRunId, actor.userId, machine.repoId])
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
 * A finished run of an open task keeps its sandbox for the task's next run:
 * paused, which E2B neither bills nor expires (docs.e2b.dev/faq/calculate-sandbox-price:
 * "Paused and killed sandboxes are not billed."; docs.e2b.dev/sandbox/persistence:
 * "A paused sandbox is kept indefinitely."). Its worker's tokens are revoked;
 * a resume mints new ones. A refused pause (503, the sandbox keeps running)
 * throws, and the lifecycle tries again on its next tick.
 */
export async function parkThreadMachine(pool: Pool, actor: Actor, runId: string,
  pause: (sandboxId: string) => Promise<unknown> = sandboxId => withE2BErrors(actor.userId, false, async () => Sandbox.pause(sandboxId, { ...await options(actor.userId, sandboxId), requestTimeoutMs: 15_000 })),
  // Connecting solely to fetch logs can resume an already paused machine.
  // Keep the uploaded run/checkpoint evidence and any previously saved tail.
  readTail: (sandboxId: string) => Promise<string | null> = async () => null,
  existing?: PoolClient, expectedFence?: ThreadMachineFence) {
  let client = existing ?? await connectForCommitEffects(pool)
  let released = false
  let archiveAttemptId: string | undefined
  let intent: { sandboxId: string; epoch: number; failures: number } | undefined
  const locked = async () => {
    const run = (await client.query('SELECT status,"leaseExpiresAt","stopRequestedAt","stopReason","startedAt","sessionId","deviceTokenId","pauseReason",report,"agentDefinition" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])).rows[0]
    const machine = (await client.query(`SELECT "sandboxId","snapshotId","operationId","deviceId","issueId","repoId","computeSeconds","runningSince",state,epoch,"workerLeaseUntil",lifecycle,"snapshotState","snapshotOperationId","filesystemSnapshotId","workerLeaseId" FROM thread_machines
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE`, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!machine?.sandboxId || machine.state === 'ended' ||
      (expectedFence?.workerLeaseId && (machine.state !== 'paused' || machine.workerLeaseId !== expectedFence.workerLeaseId)) ||
      (expectedFence && (machine.epoch !== expectedFence.epoch || machine.sandboxId !== expectedFence.sandboxId))) {
      // Recovery ignores stale observations. A person's pause must acknowledge the binding it actually parked.
      if (expectedFence?.revokeReview) throw new ComputerError(409, 'Thread machine changed before it could be paused')
      return null
    }
    if (expectedFence?.revokeReview) await (await import('../coding-workspace/review-sessions'))
      .fenceReviewSessions(client, { runIds: [runId] }, 'machine_changed')
    else if (['succeeded', 'failed'].includes(run?.status) && !run.stopRequestedAt && run.stopReason !== 'device_lost'
      && run.report?.safePoint?.session === 'exited') {
      const held = (await client.query<{ until: Date | null }>(`SELECT max(s."expiresAt") AS until FROM coding_review_sessions s
        JOIN issues i ON i.id=s."taskId" WHERE s."runId"=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3
          AND s."sandboxId"=$4 AND s."machineEpoch"=$5 AND s."machineOperationId"=$6
          AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
          AND i."ownershipState"='bound' AND i."workspaceId"=s."workspaceId"
          AND i.status NOT IN ('done','canceled','duplicate')
          AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL`,
      [runId, actor.userId, actor.workspaceId, machine.sandboxId, machine.epoch, machine.operationId])).rows[0]?.until
      if (held) return { ...machine, reviewHeldUntil: held.getTime() }
    }
    // A status alone is not a safe point. A live claim or bootstrap remains
    // responsible for commands and checkpoint upload until it acknowledges end.
    const terminal = ['succeeded', 'failed', 'stopped', 'cancelled'].includes(run?.status)
    const quotaWait = run?.status === 'paused' && run.pauseReason === 'quota_exhausted' && run.report?.safePoint?.session === 'exited' &&
      (!run.leaseExpiresAt || new Date(run.leaseExpiresAt).getTime() <= Date.now())
    const stopExpired = expectedFence?.suspendAfterStop === true && run?.stopRequestedAt && new Date(run.stopRequestedAt).getTime() + 30_000 <= Date.now()
    if ((!terminal && !quotaWait && !stopExpired && (run?.status !== 'queued' || (run.leaseExpiresAt && new Date(run.leaseExpiresAt).getTime() > Date.now()))) ||
      (!stopExpired && machine.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime() > Date.now()))
      throw new ComputerError(409, 'Only an idle unclaimed thread can pause; an active run keeps its lease')
    // Forced suspension freezes the whole VM, including an unacknowledged
    // native process. A host-only terminal transition must never unfreeze it.
    const hostEndedNative = run?.stopReason === 'device_lost' && (run.startedAt != null || run.sessionId != null || run.deviceTokenId != null)
    return { ...machine, workspaceReady: run?.report?.safePoint?.session === 'exited' && run?.startedAt != null && !run?.agentDefinition?.readOnly,
      requiresNativeExit: Boolean(stopExpired || (run?.stopRequestedAt && !machine.lifecycle?.stoppedBeforeClaim) || hostEndedNative) || machine.lifecycle?.requiresNativeExit === true }
  }
  try {
    if (!existing) await client.query('BEGIN')
    let machine = await locked()
    if (!machine) { if (!existing) await client.query('COMMIT'); return }
    if (machine.reviewHeldUntil) { if (!existing) await client.query('COMMIT'); return { reviewHeldUntil: machine.reviewHeldUntil } }
    intent = { sandboxId: machine.sandboxId, epoch: machine.epoch, failures: Number(machine.lifecycle?.failures) || 0 }
    // A previous attempt may have created the snapshot before its response was
    // lost. Reconcile even on an already paused row, without connecting.
    if (machine.snapshotId !== hostedSnapshot && threadSnapshotsEnabled() && machine.snapshotState === 'creating' && !machine.requiresNativeExit)
      await withDatabaseClient(client, () => reconcileCreatingSnapshot(client, actor, runId, machine))
    if (machine.state !== 'paused') {
      await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('phase','pause_requested','owner','run-recovery')
          ||CASE WHEN $3::boolean THEN '{"requiresNativeExit":true}'::jsonb ELSE '{}'::jsonb END,
        "lifecycleAt"=now()+interval '30 seconds' WHERE "runId"=$1 AND epoch=$2`, [runId, intent.epoch, machine.requiresNativeExit])
      armDueTimerAfterCommit(client, 'run-recovery')
      if (!existing) {
        let archiveScope: TaskWorkspaceArchiveScope | undefined
        if (machine.workspaceReady && !machine.lifecycle?.portableWorkspaceRestorePending
          && machine.issueId && machine.repoId && machine.lifecycle?.portableWorkspaceCapture !== 'ready' && portableTaskArchiveEnabled()) {
          if (Number(machine.lifecycle?.portableWorkspaceCaptureUntil) > Date.now()) {
            intent = undefined
            throw new ComputerError(409, 'Task workspace archive is being saved')
          }
          const { rows: [repo] } = await client.query<{ repoPath: string; remoteUrl: string | null }>(
            'SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2', [machine.repoId, actor.userId])
          if (repo?.remoteUrl) {
            if (!repositoryBindingMatches(repo.repoPath, repo.remoteUrl)) throw new ComputerError(409, 'Portable task workspace repository authority unavailable')
            archiveScope = { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: machine.issueId, repositoryKey: repo.repoPath }
            archiveAttemptId = randomUUID()
            await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object(
              'portableWorkspaceCapture','pending','portableWorkspaceCaptureId',$4::text,'portableWorkspaceCaptureUntil',$5::bigint),
              "lifecycleAt"=to_timestamp($5::double precision/1000)
              WHERE "runId"=$1 AND epoch=$2 AND "operationId"=$3`, [runId, machine.epoch, machine.operationId, archiveAttemptId, Date.now()+180_000])
          }
        }
        // The image must never capture a live worker credential. Revoke this
        // stage's token before the snapshot exists; a resumed machine mints a
        // new one during registration. The parked write repeats it idempotently.
        await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [machine.deviceId])
        // Commit the intent before provider I/O, then recheck the same owner.
        // A crash after E2B pauses is reconciled by the durable timer.
        await client.query('COMMIT')
        logThreadLifecycle({ runId, issueId: machine.issueId, ...intent }, { phase: 'pause_requested', provider: 'not_observed', deadline: Date.now()+30_000, computeSeconds: machine.computeSeconds })
        const fence = { runId, epoch: machine.epoch, operationId: machine.operationId, sandboxId: machine.sandboxId }
        let archive: Awaited<ReturnType<typeof prepareTaskWorkspaceArchive>> | undefined
        if (archiveScope) {
          const mask = await withDatabaseClient(client, () => secretMaskerFor({ ownerId: actor.userId, workspaceId: actor.workspaceId }))
          client.release()
          released = true
          try {
            const signal = AbortSignal.timeout(120_000)
            const { manifest, stream, dispose } = machine.snapshotId === hostedSnapshot
              ? await (await import('../eve/cloudflare-task-bridge')).captureOwnedCloudflareTaskWorkspace(pool, actor, runId, fence.operationId, mask, signal)
              : await captureE2BTaskWorkspace(await threadMachineArchiveProvider.connectRunning(actor.userId, fence.sandboxId), runId, mask, signal)
            try { archive = await prepareTaskWorkspaceArchive(pool, archiveScope, manifest, stream, signal) }
            finally {
              void stream.cancel().catch(() => undefined)
              await dispose()
            }
          } finally {
            client = await connectForCommitEffects(pool)
            released = false
          }
        }
        await client.query('BEGIN')
        machine = await locked()
        if (!machine || machine.sandboxId !== intent.sandboxId || machine.epoch !== intent.epoch) {
          await client.query('COMMIT'); return
        }
        if (machine.reviewHeldUntil) { await client.query('COMMIT'); return { reviewHeldUntil: machine.reviewHeldUntil } }
        if (archive && archiveScope) {
          if (!machine.workspaceReady || machine.operationId !== fence.operationId ||
            machine.lifecycle?.portableWorkspaceCaptureId !== archiveAttemptId ||
            !await publishTaskWorkspaceArchive(client, archiveScope, fence, archive))
            throw new ComputerError(409, 'Portable task workspace changed before it could be saved')
          await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil')
              ||jsonb_build_object('portableWorkspaceCapture','ready','portableWorkspaceSourceEpoch',$2::int,'portableWorkspaceSourceOperationId',$3::text)
            WHERE "runId"=$1 AND epoch=$2 AND "operationId"=$3`, [runId, fence.epoch, fence.operationId])
          // Publish the verified source before the pause request. The source
          // remains durable even if E2B loses the pause response.
          await client.query('COMMIT')
          await client.query('BEGIN')
          machine = await locked()
          if (!machine || machine.sandboxId !== fence.sandboxId || machine.epoch !== fence.epoch || machine.operationId !== fence.operationId) {
            await client.query('COMMIT'); return
          }
          if (machine.reviewHeldUntil) { await client.query('COMMIT'); return { reviewHeldUntil: machine.reviewHeldUntil } }
        }
      }
      if (machine.state !== 'paused') {
        const tail = machine.snapshotId === hostedSnapshot ? null : await readTail(machine.sandboxId)
        if (tail) await withDatabaseClient(client, async () =>
          saveWorkerTail(client, runId, tail, await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId }))).catch(() => undefined)
        // Snapshot before pausing. E2B pauses the sandbox while it creates the
        // image; the pause below is then idempotent. Never snapshot a machine
        // whose native process has not acknowledged exit, and never inside a
        // caller-owned transaction (the image can take longer than its budget).
        if (machine.snapshotId !== hostedSnapshot && !existing && threadSnapshotsEnabled() && !machine.requiresNativeExit)
          await withDatabaseClient(client, () => takeThreadSnapshot(client, actor, runId, machine))
        if (machine.snapshotId === hostedSnapshot) {
          const checkpoint = await releaseOwnedCloudflareTaskMachine(client, actor, runId, machine.operationId)
          if (checkpoint && checkpoint.instanceId === machine.sandboxId)
            await client.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredPreparedCheckpoint',$4::jsonb)
              WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND "operationId"=$5`,
            [runId, machine.epoch, machine.sandboxId, JSON.stringify(checkpoint), machine.operationId])
        }
        else {
          await withDatabaseClient(client, () => pause(machine.sandboxId))
          await settleE2BAwakeInterval(actor.userId, machine.sandboxId, undefined, client)
        }
      }
    }
    // An already paused provider/row still needs token revocation after a lost
    // response. Both the run and machine stay locked through this commit.
    const parked = await client.query(`UPDATE thread_machines SET state='paused',"lastActiveAt"=now(),
      "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
      "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,
      lifecycle=lifecycle||jsonb_build_object('phase','paused','owner','run-recovery','failures',0,'pausedAt',COALESCE(lifecycle->'pausedAt',to_jsonb(floor(extract(epoch FROM clock_timestamp())*1000)::bigint)))
        ||CASE WHEN $4::boolean THEN '{"requiresNativeExit":true}'::jsonb ELSE '{}'::jsonb END,
      "lifecycleAt"=COALESCE(to_timestamp((${jsonbSafeDoubleSql('lifecycle', 'pausedAt')})/1000),now())+interval '7 days'
      WHERE "runId"=$1 AND "sandboxId"=$2 AND epoch=$3 AND state<>'ended' RETURNING "computeSeconds","lifecycleAt"`, [runId, intent.sandboxId, intent.epoch, machine.requiresNativeExit])
    if (parked.rowCount) taskActivityChanged(client, runId)
    await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [machine.deviceId])
    await runChanged(client, runId)
    armDueTimerAfterCommit(client, 'run-recovery')
    const reportPause = () => {
      if (parked.rowCount) logThreadLifecycle({ runId, issueId: machine.issueId, ...intent! }, { phase: 'paused', provider: 'pause_ack', deadline: new Date(parked.rows[0].lifecycleAt).getTime(), computeSeconds: parked.rows[0].computeSeconds })
    }
    if (!existing) { await client.query('COMMIT'); reportPause() }
    else {
      try { afterDatabaseCommit(client, `thread-machine-park:${runId}`, reportPause) } catch { /* Fixtures without commit observation do not emit a success receipt. */ }
    }
  } catch (error) {
    if (!existing && !released) {
      await client.query('ROLLBACK')
      if (intent) {
        const failures = Math.min(intent.failures + 1, 16), delay = Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6))
        const failed = await client.query(`UPDATE thread_machines SET lifecycle=(CASE WHEN lifecycle->>'portableWorkspaceCaptureId'=$6
          THEN lifecycle-'portableWorkspaceCaptureId'-'portableWorkspaceCaptureUntil' ELSE lifecycle END)
          ||jsonb_build_object('phase','pause_failed','owner','run-recovery','failures',$4::int),
          "lifecycleAt"=now()+$5::double precision*interval '1 millisecond'
          WHERE "runId"=$1 AND "sandboxId"=$2 AND epoch=$3 AND state NOT IN ('ended','paused')
            AND ($6::text IS NULL OR lifecycle->>'portableWorkspaceCaptureId' IS NULL OR lifecycle->>'portableWorkspaceCaptureId'=$6)
          RETURNING "issueId","computeSeconds"`, [runId, intent.sandboxId, intent.epoch, failures, delay, archiveAttemptId ?? null])
          .catch(() => { /* The committed pause intent remains due if the DB is unavailable. */ })
        if (failed?.rowCount) logThreadLifecycle({ runId, issueId: failed.rows[0].issueId, ...intent }, { phase: 'pause_failed', reason: 'operation_failed', provider: 'unavailable', deadline: Date.now()+delay, computeSeconds: failed.rows[0].computeSeconds })
        armDueTimerSoon('run-recovery')
      }
    }
    throw error
  } finally { if (!existing && !released) client.release() }
}

/** The worker's last output, saved before a kill; never throws, never waits past readWorkerTail's timeout. */
export async function keepTailBeforeKill(pool: Pick<Pool, 'query'>, actor: Actor, runId: string, sandboxId: string, readTail: (sandboxId: string) => Promise<string | null> = async () => null) {
  try { await saveWorkerTail(pool, runId, await readTail(sandboxId), await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })) } catch { /* the kill goes ahead */ }
}

/** Closed, duplicate or deleted tasks give up their paused sandboxes for good (kill, device retired). */
export async function endClosedTaskMachines(pool: Pool, end: (actor: Actor, runId: string) => Promise<unknown> = (actor, runId) => threadMachineAction(pool, actor, runId, 'end')) {
  const { rows } = await pool.query(`SELECT m."runId",m."ownerId",m."workspaceId" FROM thread_machines m
    LEFT JOIN issues i ON i.id=m."issueId"
    WHERE m.state='paused' AND m."issueId" IS NOT NULL
      AND (i.id IS NULL OR i.status IN ('done','canceled','duplicate') OR i.content->'attrs'->'mikka'->>'deletedAt' IS NOT NULL)
    LIMIT 50`)
  let ended = 0
  for (const row of rows) {
    try { await end({ userId: row.ownerId, workspaceId: row.workspaceId }, row.runId); ended++ } catch { /* retried on the next sweep */ }
  }
  return { ended, pending: rows.length - ended }
}

const threadDesktop = { startDesktop, syncDesktopLease }
/** Display :1 and its driver lease, published under the workspace policy lock so a
 * concurrent policy change (ComputerStore.setPolicy) cannot be overwritten with an older version.
 * No person can watch or take over a thread desktop (decision 1050): the lease is never controlled. */
async function startThreadDesktop(pool: Pool, actor: Actor, runId: string, leaseId: string, sandbox: Sandbox, runtime: typeof threadDesktop, budget?: RuntimeBudget) {
  await runtime.startDesktop(sandbox, 1, true, budget)
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
    const machine = (await client.query('SELECT "botId",epoch FROM thread_machines WHERE "runId"=$1 AND "workerLeaseId"=$2 AND state<>\'ended\'', [runId, leaseId])).rows[0]
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    const policy = (await client.query('SELECT permission,version FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]
    await runtime.syncDesktopLease(sandbox, { botId: machine.botId, ownerId: actor.userId, display: 1, epoch: machine.epoch, controlledBy: null, controlUntil: 0, computerAllowed: computerPermission(policy?.permission) === 'allow', policyVersion: Number(policy?.version ?? 0) }, budget)
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

type QuestionRuntimeUpgrade = { taskId: string; attemptId: string; requestEpoch: string; stage: string; candidateId: string | null; receiptId: string; receiptDigest: string }

/** Maintenance uses the existing answer/recovery receipt for every stage. Lock
 * the task/question before the run, matching answer, claim and cancellation. */
export async function lockQuestionRuntimeUpgrade(tx: PoolClient, actor: Actor, runId: string, questionId: string, expected?: QuestionRuntimeUpgrade): Promise<QuestionRuntimeUpgrade> {
  const unavailable = (): never => { throw new ComputerError(409, 'Original question runtime is no longer current') }
  const { rows: [identity] } = await tx.query('SELECT "taskId" FROM factory_questions WHERE id=$1 AND "userId"=$2 AND "continuationRunId"=$3', [questionId, actor.userId, runId])
  if (!identity) return unavailable()
  const { rows: [task] } = await tx.query('SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE', [identity.taskId, actor.userId])
  if (!task || task.status !== 'running') return unavailable()
  const { rows } = await tx.query(`SELECT to_jsonb(q) AS question,to_jsonb(r) AS run,to_jsonb(origin.*) AS origin,e."eventId",e.request,e.result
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
    FOR SHARE OF q,a,origin,e`, [questionId, actor.userId, task.id, task.attemptId, task.stage, task.candidateId, actor.workspaceId, runId])
  if (rows.length !== 1) return unavailable()
  const { question: q, run, origin, eventId, request, result } = rows[0], saved = result?.task
  if (!q.answer || q.answer.userId !== actor.userId || q.answer.source !== q.answerSource ||
    questionFingerprint(q.answer) !== q.answerFingerprint || request?.userId !== actor.userId ||
    result?.questionId !== q.id || result.originRunId !== origin.id || result.originSessionId !== q.originSessionId ||
    result.continuationRunId !== runId || !saved || saved.id !== task.id || saved.userId !== task.userId ||
    saved.issueId !== task.issueId || saved.botId !== task.botId || saved.sourceEventId !== task.sourceEventId ||
    saved.attemptId !== task.attemptId || saved.stage !== task.stage || saved.status !== 'running' || saved.candidateId !== task.candidateId ||
    !run.agentDefinition?.definitionDigest || run.baseBranch !== origin.baseBranch ||
    ['definitionDigest', 'harness', 'model', 'subscription', 'apiKey', 'executionIdentity'].some(key =>
      !isDeepStrictEqual(run.agentDefinition[key], origin.agentDefinition?.[key]))) return unavailable()
  if (request.kind === 'question_resume') {
    if (eventId !== factoryEventId('question-resume', q.answerId) || request.source !== q.answerSource ||
      !isDeepStrictEqual(request.input, q.answer.input) || result.answerId !== q.answerId ||
      result.answerFingerprint !== q.answerFingerprint || result.originAttemptId !== q.attemptId) return unavailable()
  } else {
    const input = request.input, reference = input?.reference
    if (!input?.requestId || eventId !== factoryEventId('question-recover', input.requestId) ||
      result.historyRunId !== run.continuesRunId || input.expectedFailedRunId !== run.continuesRunId ||
      reference?.questionId !== q.id || reference.originRunId !== origin.id || reference.originSessionId !== q.originSessionId ||
      reference.binding?.taskId !== task.id || reference.binding.issueId !== task.issueId || reference.binding.candidateId !== task.candidateId) return unavailable()
  }
  const current = { taskId: task.id, attemptId: task.attemptId, requestEpoch: task.sourceEventId, stage: task.stage,
    candidateId: task.candidateId, receiptId: eventId, receiptDigest: questionFingerprint({ request, result }) }
  if (expected && !isDeepStrictEqual(current, expected)) return unavailable()
  return current
}

type UnclaimedQuestionRuntimeRecovery = {
  taskId: string; taskRevision: number; requestEpoch: string; questionRevision: number
  answerFingerprint: string; receiptDigest: string
  continuation: NonNullable<Awaited<ReturnType<typeof unclaimedPlanQuestionContinuation>>>
}

/** A failed claim owns the retained VM, but never acquired a native SID. The
 * same immutable spec receipt used by recovery is the only authority to
 * maintain that VM. Lock task/question before run/machine, as settle does. */
async function lockUnclaimedQuestionRuntimeRecovery(client: PoolClient, actor: Actor, runId: string,
  expected?: UnclaimedQuestionRuntimeRecovery): Promise<UnclaimedQuestionRuntimeRecovery | null> {
  const unavailable = (): null => {
    if (expected) throw new ComputerError(409, 'Original question runtime is no longer current')
    return null
  }
  const { rows: [task] } = await client.query<FactoryTask>(`SELECT t.* FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage='spec' AND a.status='blocked' AND a."candidateId" IS NULL
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN factory_questions q ON q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
      AND q.id::text=r."questionContinuation"->>'questionId' AND q."continuationRunId"=r.id
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=t."userId"
    WHERE r.id=$1 AND t."userId"=$2 AND b."workspaceId"=$3
      AND t.stage='spec' AND t.status='blocked' AND t."candidateId" IS NULL
      AND q.stage='spec' AND q.status='blocked' AND q."candidateId" IS NULL
      AND r.status='failed' AND r."sessionId" IS NULL AND r."startedAt" IS NULL
    FOR UPDATE OF t`, [runId, actor.userId, actor.workspaceId])
  if (!task) return unavailable()
  const { rows: [question] } = await client.query(`SELECT revision,"answerFingerprint",id FROM factory_questions
    WHERE "taskId"=$1 AND "userId"=$2 AND "continuationRunId"=$3 AND stage='spec' AND status='blocked'
      AND "candidateId" IS NULL FOR SHARE`, [task.id, actor.userId, runId])
  if (!question) return unavailable()
  const continuation = await unclaimedPlanQuestionContinuation(client, task, runId)
  if (!continuation || continuation.continuationAttemptId !== task.attemptId || continuation.questionId !== question.id) return unavailable()
  // A historical definition can predate executionIdentity. Keep this device
  // fence explicit, including the transaction that publishes new credentials.
  const device = await client.query(`SELECT 1 FROM devices d JOIN agent_runs r ON r."deviceId"=d.id AND r."userId"=d."ownerId"
    WHERE r.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true FOR SHARE OF d`, [runId, actor.userId])
  if (!device.rowCount) return unavailable()
  const { rows: [receipt] } = await client.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2 FOR SHARE',
    [task.id, continuation.recoveryEventId])
  if (!receipt) return unavailable()
  const current = { taskId: task.id, taskRevision: task.revision, requestEpoch: task.sourceEventId,
    questionRevision: question.revision, answerFingerprint: question.answerFingerprint,
    receiptDigest: questionFingerprint(receipt), continuation }
  if (expected && !isDeepStrictEqual(current, expected)) throw new ComputerError(409, 'Original question runtime is no longer current')
  return current
}

/** Registration rejects a concurrent Stop. Release only the failed worker's
 * bound allocation, or an expired lease after a lost registration response.
 * The ordinary Stop path still owns every native-history and provider check. */
export async function releaseStoppedRegistration(pool: Pool, actor: Actor, runId: string, leaseId: string, expired: boolean) {
  const statement = new PgDialect().sqlToQuery(sql`
    UPDATE thread_machines m SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=now()
    FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}
      AND r.status='queued' AND r."stopRequestedAt" IS NOT NULL AND r.thread_id IS NOT NULL AND r."issueId" IS NULL
      AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL AND r."leaseExpiresAt" IS NULL
      AND r."worktreePath" IS NULL AND r."questionContinuation" IS NULL AND m."botId"=b."botId"
      AND NOT EXISTS (SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)
      AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
      AND m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId" AND m."issueId" IS NULL
      AND m."sandboxId" IS NOT NULL AND ((m."deviceId"=r."deviceId" AND m."repoId"=r."deviceRepoId"
        AND EXISTS (${standaloneRunBinding(actor.userId, actor.workspaceId, runId)})) OR (${unboundAllocation(actor, runId)}))
      AND m."workerLeaseId"=${leaseId} AND (NOT ${expired} OR m."workerLeaseUntil"<=now()) AND m.state<>'ended'`)
  return Boolean((await pool.query(statement.sql, statement.params)).rowCount)
}

/** The queued run is moved to a dedicated device before any worker can claim
 * it. Bot workers are denied these runs by claimCloudRun. */
export async function ensureThreadMachine(...args: Parameters<typeof ensureThreadMachineInternal>) {
  const [pool, actor, runId] = args
  z.uuid().parse(runId)
  const { rows: [run] } = await pool.query<typeof agentRuns.$inferSelect>(`SELECT r.* FROM agent_runs r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId"`, [runId, actor.userId, actor.workspaceId])
  if (!run) throw new ComputerError(404, 'Thread unavailable')
  // Admission precedes even retained-machine connect/refresh. A refusal must
  // not acquire provisioning custody, rewrite its timer, or disturb an old VM.
  return withRunProjectResources(pool, run, async () => {
    let resourceRefused = false
    const compute = admittedTaskCompute(run.agentDefinition)
    try {
      return await cloudStartupSpan('cloud.thread.ensure', cloudStartupRunAttributes(args[2]), async () => {
        if (!compute) throw new ComputerError(409, 'Task machine placement is unavailable')
        if (compute.provider === 'cloudflare') {
          if (args[5]) throw new ComputerError(409,'Cloudflare task images are release-bound')
          return (await import('./sponsored-lifecycle')).ensureSponsoredTaskMachine(pool,actor,runId)
        }
        const result = await ensureThreadMachineInternal(...args)
        // Do this after the bootstrap client is released. A queued reply may
        // immediately provision a successor on this very machine.
        if ('registeredStandalone' in result && result.registeredStandalone) await wakeThreadDelivery(actor.userId, runId)
        return { runId: result.runId, state: result.state }
      })
    } catch (error) {
      resourceRefused = isProjectExecutionRefusal(error)
      const failedStart = threadMachineStartFailure(error)
      if (failedStart && !run.issueId && await releaseStoppedRegistration(pool, actor, runId, failedStart.leaseId, false))
        await acknowledgeQueuedThreadStop(pool, actor, runId, args[3])
      if (compute?.sku && !resourceRefused) {
        const { CloudflareTaskProviderError } = await import('../eve/cloudflare-task-bridge')
        const unavailable = compute.provider === 'cloudflare'
          ? error instanceof CloudflareTaskProviderError && (error.status === 429 || error.status >= 500)
          : error instanceof E2BKeyError && ['e2b_unavailable', 'e2b_template_unavailable', 'e2b_limit_reached'].includes(error.code)
        if (unavailable) {
          const retryable = new TaskComputeUnavailable(compute.provider, error)
          const failed = threadMachineStartFailure(error)
          if (failed) failedThreadStarts.set(retryable, failed)
          throw retryable
        }
      }
      throw error
    } finally {
      // Every admitted wake, including resume/replay/retained-stage adoption,
      // leaves the existing durable timer responsible if its request disappears.
      // The provisioning transaction already stored a deadline before E2B I/O.
      if (!resourceRefused) {
        await pool.query(`UPDATE thread_machines SET "lifecycleAt"=CASE WHEN "lifecycleAt">now() THEN "lifecycleAt" ELSE now() END
          WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
            AND (state<>'ended' OR "sandboxId" IS NOT NULL OR "workerLeaseUntil" IS NOT NULL)`, [runId, actor.userId, actor.workspaceId])
          .catch(() => { /* The previous durable deadline and recovery sweep remain. */ })
        armDueTimerSoon('run-recovery')
      }
    }
  })
}

export type ThreadMachineStartMode = 'standalonePending' | Readonly<{
  epoch: number
  sandboxId: string
  workerLeaseId: string | null
  reconcileId: string
  disconnected?: boolean
}>

async function ensureThreadMachineInternal(pool: Pool, actor: Actor, runId: string, provider: typeof threadMachineProvider & { selectEnvironmentSnapshot?: typeof import('../project-resources/environment-snapshots').readyEnvironmentSnapshot; state?: (sandboxId: string, ownerId: string, budget?: RuntimeBudget) => Promise<string> } = threadMachineProvider, desktop = threadDesktop, refreshRuntime = false, startMode?: ThreadMachineStartMode) {
  z.uuid().parse(runId)
  let refreshDeadline = refreshRuntime ? Date.now() + 240_000 : undefined
  const budgetUntil = (deadline: number): RuntimeBudget => maximumMs => {
    const remaining = Math.min(maximumMs, deadline - Date.now())
    if (remaining <= 0) throw new ComputerError(503, 'Task runtime refresh timed out')
    return remaining
  }
  let refreshBudget = refreshDeadline ? budgetUntil(refreshDeadline) : undefined
  const client = await connectForCommitEffects(pool)
  const leaseId = randomUUID()
  const timings = cloudStartupPhases(cloudStartupRunAttributes(runId))
  let refreshPhase: RuntimeRefreshPhase = timings.next('admission')
  let parallelFailurePhase: RuntimeRefreshPhase | undefined
  let exactQuestionMachine = false
  let retainedSandboxId: string | undefined
  let retainedStopAcknowledged = false
  let upgradeRetainedRuntime = false
  let questionRuntimeUpgrade: QuestionRuntimeUpgrade | undefined
  let unclaimedQuestionRecovery: UnclaimedQuestionRuntimeRecovery | null = null
  let unclaimedRuntimeSwitchStarted = false
  let selectEnvironmentSnapshot = false
  let reservedStartLease = false
  let preparingEnvironment = false
  let runtimeRollback: (() => Promise<void>) | undefined
  let verifyRefreshedRuntime: (() => Promise<unknown>) | undefined
  let workerBroker: WorkerBootstrapBroker | undefined
  const portableTransfer: { archive: Awaited<ReturnType<typeof loadTaskWorkspaceArchive>> } = { archive: null }
  try {
    await client.query('BEGIN')
    if (refreshBudget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${refreshBudget(5_000)}ms`])
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    // Different runs of one task must serialize the choice to adopt/create,
    // even if both admitted requests arrive before either records a sandbox.
    const taskOwner = (await client.query('SELECT "issueId" FROM agent_runs WHERE id=$1 AND "userId"=$2', [runId, actor.userId])).rows[0]
    if (taskOwner?.issueId) await lockTaskMachine(client, actor, taskOwner.issueId)
    // Recovery takes policy before question/run locks. Acquire its order while
    // reserving maintenance so a blocked continuation cannot transfer custody.
    if (refreshRuntime) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      unclaimedQuestionRecovery = await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId)
    }
    const run = (await client.query(`SELECT r.*${refreshRuntime ? ',r."stopRequestedAt"::text AS "registrationStopRequestedAt"' : ''},r."baseBranch" AS "runBaseBranch",COALESCE(r."agentDefinition"->>'harness',agent.harness) AS "runHarness",b."workspaceId",b."botId" AS "runtimeBotId",repo."repoPath",repo."remoteUrl",repo."baseBranch",repo."verifyCommand"
      FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      LEFT JOIN agents agent ON agent.id=r."agentId"
      JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId"
      JOIN cloud_machines m ON m."workspaceId"=b."workspaceId" AND m."ownerId"=b."ownerId"
      WHERE r.id=$1 AND r."userId"=$2 AND b."workspaceId"=$3 AND r."workspaceId"=b."workspaceId" FOR UPDATE OF r FOR SHARE OF repo`, [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!run || !(refreshRuntime ? ['succeeded','failed','stopped','cancelled'] : ['queued', 'preparing', 'running', 'waiting_input']).includes(run.status)) throw new ComputerError(404, 'Thread unavailable')
    // The public preflight can precede a placement change. Recheck the locked
    // Run/target on this APP executor, borrowing its already-held WS lease.
    await assertRunProjectResources(client, { ...run, baseBranch: run.runBaseBranch })
    return await withRunSpan('cloud.thread.provision', { ...cloudStartupRunAttributes(runId), 'mikka.run_id': runId }, async () => {
    if (!refreshRuntime) {
      refreshPhase = timings.next('execution_identity')
      await revalidateExecutionIdentity(client, run)
      refreshPhase = timings.next('admission')
    }

    exactQuestionMachine = run.questionContinuation?.requireSessionResume === true
    const repositoryTask = Boolean(run.remoteUrl)
    const compute = admittedTaskCompute(run.agentDefinition)
    if (!compute || compute.provider !== 'e2b') throw new ComputerError(409, 'Task machine provider changed')
    const machineSize = compute.sku?.provider === 'e2b' ? compute.sku.size : run.agentDefinition?.projectExecution?.environment?.e2bMachineSize ?? undefined
    const requireVerifiedHardware = run.agentDefinition?.taskCompute?.requireVerifiedHardware === true
    const priorSource = compute.sku && !exactQuestionMachine && !refreshRuntime && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
      ? await previousTaskComputeSource(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, runId, repositoryKey: run.repoPath })
      : null
    const requiresPortableSource = priorSource && (allocatedTaskProvider(priorSource) !== 'e2b' ||
      (priorSource.size !== null && priorSource.size !== machineSize) || (requireVerifiedHardware && !priorSource.hardwareVerified))
    if (requiresPortableSource && (priorSource.capture !== 'ready' || !portableTaskArchiveEnabled()))
      throw new TaskWorkspaceArchiveUnavailable()
    const freshTemplate = () => repositoryTask ? sizedTaskTemplate(run.runHarness, machineSize, runtimeEnv(), requireVerifiedHardware) : computerTemplate()
    let machine = (await client.query('SELECT * FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [runId])).rows[0]
    const standalone = run.issueId === null && run.thread_id != null
    const standaloneSource = standalone && (run.retryOf ?? run.continuesRunId)
    // The after-commit wake and recovery may race. Neither may re-bootstrap
    // the other's already acquired worker, even after it has registered.
    let reconnectAllocation = false
    if (startMode) {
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
    }
    if (standalone && (!machine || machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
      machine.botId !== run.runtimeBotId || machine.issueId !== null || run.botId !== null ||
      (machine.deviceId && (machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId)) ||
      (!repositoryTask && run.repoPath !== `thread:${run.thread_id}`))) throw new ComputerError(409, 'Thread placement unavailable')
    if (machine?.snapshotId === hostedSnapshot || run.agentDefinition?.taskMachine) throw new ComputerError(409,'Task machine provider changed')
    // Stop check 1 shares the explicit Stop path's native-history and lease
    // fence. A never-started bootstrap can end; an adopted task's filesystem
    // remains available even when this particular queued run never claimed.
    if (run.status === 'queued' && run.stopRequestedAt) {
      if (exactQuestionMachine) throw new ComputerError(409, 'Thread stopped')
      if (!await canAcknowledgeQueuedThreadStop(client, actor, run, machine)) throw new ComputerError(409, 'Task runtime is busy')
      const retain = machine?.sandboxId ? await isTransferredStandaloneMachine(client, actor, runId) : false
      const stale = await endStopRequestedRun(client, actor, runId, undefined, retain)
      retainedStopAcknowledged ||= retain
      await afterRunEnded(actor.userId, runId)
      if (stale) {
        await provider.kill(stale, actor.userId)
        await settleE2BAwakeInterval(actor.userId, stale)
        await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId: stale, operationId: machine.operationId })
      }
      throw new ComputerError(409, 'Thread stopped')
    }
    // connect resumes provider-paused native execution before local worker
    // maintenance can inspect its journal. Require the daemon's exit receipt first.
    if (machine?.sandboxId && (machine.lifecycle?.requiresNativeExit === true || run.stopRequestedAt ||
      (run.stopReason === 'device_lost' && (run.startedAt != null || run.sessionId != null || run.deviceTokenId != null))) && run.report?.safePoint?.session !== 'exited')
      throw new ComputerError(409, 'Task runtime is busy')
    if (!refreshRuntime && !exactQuestionMachine && (run.issueId || standalone) && machine?.sandboxId && machine.deviceId &&
      machine.ownerId === actor.userId && machine.workspaceId === actor.workspaceId && machine.issueId === run.issueId &&
      (['paused','error'].includes(machine.state) || (machine.state === 'running' && run.status === 'queued'))) retainedSandboxId = machine.sandboxId
    if (exactQuestionMachine && run.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
    if (retainedSandboxId && !refreshRuntime && (run.status !== 'queued' || run.stopRequestedAt)) throw new ComputerError(409, 'Retained task runtime is not queued')
    if (repositoryTask && !repositoryBindingMatches(run.repoPath, run.remoteUrl)) throw new ComputerError(409, 'Repository identity unavailable')
    if (exactQuestionMachine) {
      refreshPhase = timings.next('question_machine')
      const continuation = run.questionContinuation
      if (!continuation?.requireSessionResume || typeof continuation.requiredSandboxId !== 'string' ||
        !machine?.sandboxId || machine.sandboxId !== continuation.requiredSandboxId ||
        machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
        machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId || machine.issueId !== run.issueId ||
        machine.botId !== run.runtimeBotId) throw new ComputerError(409, 'Original question machine unavailable')
      if (refreshRuntime && (run.status !== 'failed' || (run.sessionId !== continuation.originSessionId &&
        !(run.sessionId === null && unclaimedQuestionRecovery)))) throw new ComputerError(409, 'Original question machine unavailable')
      refreshPhase = timings.next('question_source')
      const source = await client.query(`SELECT 1 FROM factory_questions q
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
        FOR SHARE OF q,origin,b,m`, [continuation.questionId,actor.userId,runId,continuation.originRunId,continuation.originSessionId,
        run.agentId,run.deviceId,run.deviceRepoId,actor.workspaceId,run.runtimeBotId,run.issueId,machine.snapshotId,refreshRuntime])
      if (!source.rowCount) throw new ComputerError(409, 'Original question machine unavailable')
      refreshPhase = timings.next('question_machine')
      // A live worker may have claimed between answer commit and this wake.
      // Its lease, credentials and native process must remain untouched.
      if (['preparing','running','waiting_input'].includes(run.status) && run.leaseExpiresAt && new Date(run.leaseExpiresAt).getTime()>Date.now()) {
        await client.query('COMMIT'); return { runId, state: 'running' }
      }
      if (machine.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime()>Date.now()) throw new ComputerError(409,'Thread provisioning in progress')
    }
    refreshPhase = timings.next('admission')
    if (refreshRuntime && (!machine?.sandboxId || !machine.deviceId || !threadMachineTemplateKind(machine))) throw new ComputerError(409, 'Existing official task runtime required')
    if (refreshRuntime) {
      if (machine.ownerId!==actor.userId || machine.workspaceId!==actor.workspaceId || machine.deviceId!==run.deviceId) throw new ComputerError(404,'Thread unavailable')
      const idle = await client.query(`SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true
        AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r."deviceId"=d.id AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`,[machine.deviceId,actor.userId])
      if (!idle.rowCount) throw new ComputerError(409,'Task runtime is busy')
    }
    if (refreshRuntime && machine.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime() > Date.now()) throw new ComputerError(409, 'Thread provisioning in progress')
    if (machine?.state === 'ended') throw new ComputerError(409, 'Thread ended')
    if (!reconnectAllocation && !exactQuestionMachine && !retainedSandboxId && machine?.state === 'running' && machine.sandboxId) {
      refreshPhase = timings.next('provider_state')
      const base = await options(actor.userId, machine.sandboxId!)
      const state = await withE2BErrors(actor.userId, false, () => Sandbox.getInfo(machine.sandboxId, { ...base, ...runtimeRequestOptions(refreshBudget), ...(refreshBudget ? { retries: 0 } : {}) })).catch((error: unknown) => {
        if (sandboxGone(error)) return null
        throw error
      })
      refreshPhase = timings.next('admission')
      if (!state) machine = await replaceGoneSandbox(client, runId, freshTemplate())
      else if (state.state !== 'paused' && !refreshRuntime) {
        const current = await provider.connect(machine.sandboxId, actor.workspaceId)
        if ((await current.files.read('/opt/mikka/worker-source-sha', {user:'root'})).trim() !== readEnv('MIKKA_CLOUD_WORKER_SHA')) throw new ComputerError(409, 'Worker version mismatch; refresh the idle task runtime')
        await switchOfficialWorkerRelease(current,{sourceCommit:readEnv('MIKKA_CLOUD_WORKER_SOURCE_COMMIT') ?? '',workerSha:readEnv('MIKKA_CLOUD_WORKER_SHA') ?? '',previousSha:readEnv('MIKKA_CLOUD_WORKER_SHA') ?? ''},{deviceId:machine.deviceId,workspaceId:actor.workspaceId,operationId:leaseId},'verify')
        await client.query('COMMIT'); return { runId, state: 'running' }
      }
    }
    if (!reconnectAllocation && !exactQuestionMachine && !retainedSandboxId && machine?.state === 'running' && machine.sandboxId) {
      // The provider paused this sandbox on its own timeout. E2B stops billing
      // at pause, so persist the end of the running interval before resuming.
      await client.query(`UPDATE thread_machines SET "computeSeconds"="computeSeconds"+GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,"runningSince"=NULL,state='paused' WHERE "runId"=$1 AND "runningSince" IS NOT NULL`, [runId])
      taskActivityChanged(client, runId)
      machine.state = 'paused'
    }
    if (machine?.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime() > Date.now() && machine.state !== 'paused') throw new ComputerError(409, 'Thread provisioning in progress')
    if ((standaloneSource && !machine.sandboxId) || !machine || machine.snapshotId === 'pending' || (!machine.sandboxId && (!cloudTemplateOrigin(machine.snapshotId)
      || await e2bCanReplaceOperation(client, actor.userId, machine.operationId)))) {
      // A follow-up keeps this task's own machine. A new repository task starts
      // from the anonymous ready template of its harness (E2B's claude or codex
      // with Mikka's worker, decision 2026-11-01-2335): the daemon clones its admitted
      // remote and creates the task worktree from the configured base branch.
      // Non-repository work starts from the official desktop template too.
      const kind = !repositoryTask ? 'desktop' : run.runHarness === 'claude_code' ? 'claude' : run.runHarness === 'codex' ? 'codex' : null
      const newThread = run.threadRelation === 'fork' || run.threadRelation === 'side'
      let adopted
      if (standaloneSource) {
        if (!kind || newThread) throw new RetainedTaskMachineUnavailable()
        adopted = await adoptStandaloneMachine(client, actor, runId, run.runtimeBotId, standaloneSource)
      } else if (!newThread && !requiresPortableSource && run.issueId && kind) {
        adopted = await adoptTaskMachine(client, actor, runId, run, kind)
      }
      if (adopted) { machine = adopted; retainedSandboxId = adopted.sandboxId }
      else {
        if (run.issueId) await assertTaskMachineAvailable(client, actor, run.issueId, runId)
        const template = freshTemplate()
        selectEnvironmentSnapshot = repositoryTask
        machine = (await client.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","snapshotId","operationId",state,"templateKind")
          VALUES ($1,$2,$3,$4,$5,$6,$7,'starting',$8) ON CONFLICT ("runId") DO UPDATE SET
          "snapshotId"=EXCLUDED."snapshotId","templateKind"=EXCLUDED."templateKind","issueId"=EXCLUDED."issueId",
          "operationId"=EXCLUDED."operationId","environmentSnapshotId"=NULL RETURNING *`,
          [runId, actor.workspaceId, actor.userId, run.runtimeBotId, run.issueId ?? null, template, randomUUID(), cloudTemplateOrigin(template)?.kind ?? null])).rows[0]
      }
    }
    if (retainedSandboxId && !refreshRuntime) {
      // Adoption is host-owned and remains fenced before any provider I/O.
      // A replay may reuse its own queued run, never another active executor.
      if (run.status !== 'queued' || run.stopRequestedAt || (run.leaseExpiresAt && new Date(run.leaseExpiresAt).getTime() > Date.now()) ||
        (machine.workerLeaseUntil && new Date(machine.workerLeaseUntil).getTime() > Date.now()))
        throw new ComputerError(409, 'Retained task runtime is busy')
      const idle = await client.query(`SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d.enabled=true
        AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=d.id AND active.id<>$3
          AND active.status NOT IN ('succeeded','failed','stopped','cancelled'))`, [machine.deviceId, actor.userId, runId])
      if (!idle.rowCount) throw new ComputerError(409, 'Retained task runtime is busy')
      refreshDeadline = Date.now() + 240_000
      refreshBudget = budgetUntil(refreshDeadline)
    }
    // Cloud recovery must know which provider account owns this exact operation
    // even if the process exits immediately after the provisioning lease commits.
    if (isCloudEdition() && !machine.sandboxId) await e2bCreateAccount(actor.userId, machine.operationId, undefined, client)
    // Persist the official template and operation ID before provider requests.
    const reservation = await client.query<{ epoch: number }>(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '15 minutes',epoch=epoch+1,"lifecycleAt"=now(),
      lifecycle=(lifecycle-'pausedAt'-'providerMissingAt'-'providerMissingReceipt'-'reconcileId'-'reconcileUntil'-'creationMissingAt')||jsonb_build_object('phase',CASE WHEN "sandboxId" IS NULL THEN 'create_requested' ELSE 'resume_requested' END,'owner','run-recovery','failures',0,'startFailures',CASE WHEN lifecycle->>'phase'='start_failed' THEN COALESCE(${jsonbSafeIntSql('lifecycle','startFailures')},0) ELSE 0 END)
        ||CASE WHEN "sandboxId" IS NULL AND $4::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END,
      state=CASE WHEN $3::boolean AND state='running' THEN 'error' ELSE state END WHERE "runId"=$1 RETURNING epoch`, [runId, leaseId, Boolean(retainedSandboxId), isCloudEdition()])
    armDueTimerAfterCommit(client, 'run-recovery')
    await client.query('COMMIT')
    reservedStartLease = true
    if (exactQuestionMachine) {
      // Provider I/O happens after the lease transaction. A running original VM
      // already has its worker; only a paused VM needs bootstrap after connect.
      refreshPhase = timings.next('provider_state')
      const state = provider.state ? await provider.state(machine.sandboxId, actor.userId, refreshBudget) :
        (await withE2BErrors(actor.userId, false, async () => Sandbox.getInfo(machine.sandboxId, { ...await options(actor.userId, machine.sandboxId!), ...runtimeRequestOptions(refreshBudget), ...(refreshBudget ? { retries: 0 } : {}) }))).state
      if (state !== 'running' && state !== 'paused') throw new ComputerError(409,'Original question machine unavailable')
      if (state === 'running' && machine.state === 'running' && !refreshRuntime) {
        await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2',[runId,leaseId])
        return { runId, state: 'running' }
      }
    }
    refreshPhase = timings.next('connect')
    let connected = machine.sandboxId ? await provider.connect(machine.sandboxId, actor.workspaceId, refreshBudget).catch((error: unknown) => {
      if (sandboxGone(error)) return null
      throw error
    }) : null
    if (reconnectAllocation && connected?.sandboxId !== machine.sandboxId)
      throw new ComputerError(409, 'Original thread machine unavailable')
    if (exactQuestionMachine && (!connected || connected.sandboxId !== machine.sandboxId)) throw new ComputerError(409, 'Original question machine unavailable')
    if (refreshRuntime && !connected) throw new ComputerError(409, 'Original task machine unavailable')
    // A resumed or adopted VM now holds newer state than its parked image. Mark
    // the image stale so the next park takes a fresh one; keep the reference
    // for cleanup. The image still serves a restore if the VM disappears before
    // this connection succeeded.
    if (connected && !refreshRuntime && !exactQuestionMachine && machine.snapshotState === 'ready')
      await pool.query(`UPDATE thread_machines SET "snapshotState"='failed'
        WHERE "runId"=$1 AND "sandboxId"=$2 AND "snapshotState"='ready' AND state<>'ended'`, [runId, machine.sandboxId])
    // The provider lost this task's VM. Prefer its own filesystem snapshot over
    // the official template; the restore helper re-fences the same task, owner,
    // workspace, repository and template kind before any provider I/O.
    const pendingPortableRestore = machine.lifecycle?.portableWorkspaceRestorePending === true
    if ((!connected || pendingPortableRestore) && !refreshRuntime && !exactQuestionMachine && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
      && (!run.agentDefinition?.readOnly || requiresPortableSource || pendingPortableRestore) && portableTaskArchiveEnabled()) {
      const { rows: [last] } = await drizzle(client).execute<{ state: string; runId: string; epoch: string | null; operationId: string | null }>(sql`
        SELECT m.lifecycle->>'portableWorkspaceCapture' AS state, m."runId",
          m.lifecycle->>'portableWorkspaceSourceEpoch' AS epoch, m.lifecycle->>'portableWorkspaceSourceOperationId' AS "operationId"
        FROM thread_machines m JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
        JOIN device_repos repo ON repo.id=m."repoId" AND repo."userId"=m."ownerId"
        WHERE m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId"=${run.issueId} AND repo."repoPath"=${run.repoPath}
          AND ${taskWorkspaceArchiveSource(sql`${run.continuesRunId}`, sql`${run.thread_id}`, sql`${run.threadRelation === 'fork' ? run.parentRunId : null}`)}
          AND m.lifecycle ? 'portableWorkspaceCapture' ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1`)
      if (last?.state === 'pending' || last?.state === 'writing') throw new ComputerError(409, 'Latest task workspace archive is incomplete')
      if (last) portableTransfer.archive = await loadTaskWorkspaceArchive(client, {
        ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, repositoryKey: run.repoPath,
      }, last.runId, AbortSignal.timeout(120_000))
      const source = portableTransfer.archive?.source
      if (last?.state === 'ready' && (source
        ? source.epoch !== Number(last.epoch) || source.operationId !== last.operationId
        : run.threadRelation !== 'fork'))
        throw new ComputerError(409, 'Latest task workspace archive is unavailable')
    }
    const portableWorkspace = portableTransfer.archive
    if (requiresPortableSource && !connected && (portableWorkspace
      ? portableWorkspace.source.runId !== priorSource.runId : run.threadRelation !== 'fork'))
      throw new TaskWorkspaceArchiveUnavailable()
    if (pendingPortableRestore && !portableWorkspace)
      throw new ComputerError(409, 'Pending task workspace restore is unavailable')
    const restoreCandidate = !portableWorkspace && machine.snapshotId !== hostedSnapshot && !refreshRuntime && !exactQuestionMachine && threadSnapshotsEnabled() &&
      machine.snapshotState === 'ready' && Boolean(machine.filesystemSnapshotId) &&
      (machine.sandboxId ? !connected : ['restore', 'error'].includes(machine.state))
    let restored: Awaited<ReturnType<typeof restoreThreadMachineFromSnapshot>> = null
    if (restoreCandidate) {
      refreshDeadline = Date.now() + 240_000
      refreshBudget = budgetUntil(refreshDeadline)
      const restoreTemplate = freshTemplate()
      const restoreKind = cloudTemplateOrigin(restoreTemplate)?.kind
        ?? (run.remoteUrl ? (run.runHarness === 'claude_code' ? 'claude' : 'codex') : 'desktop')
      restored = await restoreThreadMachineFromSnapshot(pool, actor, runId, leaseId,
        { sandboxId: machine.sandboxId ?? null, kind: restoreKind }, restoreTemplate, provider)
    }
    if (retainedSandboxId && portableWorkspace) retainedSandboxId = undefined
    if (retainedSandboxId && (!connected || connected.sandboxId !== retainedSandboxId) && !restored)
      throw new ComputerError(409, 'Retained task machine unavailable')
    if (machine.sandboxId && !connected && !restored) {
      // No usable snapshot: recreate this thread from its official template.
      machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
      if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
    if (restored) machine = restored.machine
    const fresh = !connected && !restored && !machine.sandboxId && !machine.deviceId
    let started = restored?.sandbox ?? connected
    if (!started) {
      const metadata = () => ({ application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: machine.operationId })
      let candidate: { id: string; providerId: string } | null = null
      const execution = run.agentDefinition?.projectExecution
      if ((selectEnvironmentSnapshot || machine.environmentSnapshotId) && execution?.environment && execution.repositoryClone === 'start') {
        const { readyEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
        candidate = await (provider.selectEnvironmentSnapshot ?? readyEnvironmentSnapshot)({
          workspaceId: actor.workspaceId, userId: actor.userId, environmentId: execution.environment.id,
          revision: execution.environment.revision, templateId: machine.snapshotId,
        })
      }
      // Before reusing a persisted intent, recheck all cached repository grants,
      // the worker version, and the flag. An obsolete intent gets a new key.
      if (machine.environmentSnapshotId && machine.environmentSnapshotId !== candidate?.id) {
        machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
        if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
        candidate = null
      }
      if (candidate) {
        const reserved = await pool.query(`UPDATE thread_machines SET "environmentSnapshotId"=$3 WHERE "runId"=$1
          AND "workerLeaseId"=$2 AND "operationId"=$4 AND state<>'ended' AND "sandboxId" IS NULL RETURNING "runId"`,
          [runId, leaseId, candidate.id, machine.operationId])
        if (!reserved.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
        machine.environmentSnapshotId = candidate.id
        try {
          started = await threadLifecycleProvider.createFromSnapshot(candidate.providerId, machine.operationId, metadata(), actor.userId, machine.snapshotId)
        } catch (error) {
          if (!snapshotUnusable(error)) throw error
          if (!await e2bSnapshotFallbackSafe(pool, actor.userId, machine.operationId)) throw error
          const cacheKind = cloudTemplateOrigin(machine.snapshotId)?.kind
          if (execution?.environment && (cacheKind === 'claude' || cacheKind === 'codex')) {
            const { rebuildMissingEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
            await rebuildMissingEnvironmentSnapshot(actor.userId, {
              workspaceId: actor.workspaceId, environmentId: execution.environment.id, templateKind: cacheKind,
            }, candidate.id, execution.environment.revision).catch(() => undefined)
          }
          machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
          // error-cause: the 409 reports a lost provisioning lease during the template fallback.
          if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
        }
      }
      if (!started && execution?.environment) {
        const { beginTaskEnvironmentPreparation } = await import('../project-resources/cloudflare-environment-snapshot')
        preparingEnvironment = await beginTaskEnvironmentPreparation(pool, actor, runId, 'e2b')
      }
      started ??= await provider.create(machine.snapshotId, machine.operationId, metadata(), actor.userId)
    }
    const anonymousFreshMachine = fresh && !machine.environmentSnapshotId && ['claude', 'codex'].includes(cloudTemplateOrigin(machine.snapshotId)?.kind ?? '')
    const sandbox = started
    connected = null
    refreshPhase = timings.next('record_sandbox')
    const recorded = await recordThreadSandbox(pool, runId, sandbox.sandboxId, leaseId, machine.operationId, Boolean(portableWorkspace))
    if (!recorded) {
      // An end can win while Sandbox.create is in flight. The just-created
      // sandbox is not in the row end observed, so this worker must clean it up.
      if (!machine.sandboxId) {
        // Record it even after end so a failed kill remains retryable. A newer
        // lease may share the idempotent sandbox and must not have it killed.
        if (await recordCancelledSandbox(pool, runId, sandbox.sandboxId, machine.operationId)) {
          const killed = await killSandboxWithRetryDetailed(pool, actor.userId, sandbox.sandboxId, async (ownerId, id) => {
            const keyId = await provider.kill(id, ownerId)
            return typeof keyId === 'string' ? keyId : undefined
          })
          if (killed.acknowledged) await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId: sandbox.sandboxId, operationId: machine.operationId })
          // Once the provider acknowledges the kill, the retry row owns any
          // remaining settlement. Before that acknowledgement the machine row
          // must keep the sandbox visible instead of closing its interval.
          if (standalone && killed.acknowledged) await pool.query(`UPDATE thread_machines SET "sandboxId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=NULL,
            lifecycle=(COALESCE(lifecycle,'{}'::jsonb)-'reconcileId'-'reconcileUntil')||'{"phase":"retired"}'::jsonb
            WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "operationId"=$4 AND "sandboxId"=$5
              AND state='ended' AND "workerLeaseId" IS NULL AND lifecycle->>'phase' IN ('retired','retire_requested')`,
          [runId, actor.userId, actor.workspaceId, machine.operationId, sandbox.sandboxId])
        } else {
          await retireSupersededThreadSandbox(pool, actor, runId, machine.operationId, sandbox.sandboxId, provider)
        }
      }
      throw new ComputerError(409, 'Thread provisioning cancelled')
    }
    if (restored) {
      // The restored VM now holds the task's state; keep the retained-runtime
      // upgrade/failure paths fenced on this exact sandbox.
      machine.sandboxId = sandbox.sandboxId
      retainedSandboxId = sandbox.sandboxId
      // The source image is the state this VM started from, not its future
      // state. Mark it stale so the next park takes a fresh image and only
      // then deletes this one; the reference stays for cleanup if the row is
      // ended first.
      await pool.query(`UPDATE thread_machines SET "snapshotState"='failed'
        WHERE "runId"=$1 AND "sandboxId"=$2 AND state<>'ended'`, [runId, sandbox.sandboxId])
    }
    refreshPhase = timings.next('post_connect_admission')
    // Stop check 2: a stop may have landed while the first transaction was committed and the
    // sandbox was being created. Re-take the run lock and check again before the worker starts.
    await client.query('BEGIN')
    if (refreshBudget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${refreshBudget(5_000)}ms`])
    if (unclaimedQuestionRecovery) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId, unclaimedQuestionRecovery)
    }
    const again = (await client.query('SELECT status,"stopRequestedAt" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])).rows[0]
    if (exactQuestionMachine && again?.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
    if (again?.status === 'queued' && again.stopRequestedAt) {
      const retain = machine?.sandboxId ? await isTransferredStandaloneMachine(client, actor, runId) : false
      const stale = await endStopRequestedRun(client, actor, runId, undefined, retain)
      retainedStopAcknowledged ||= retain
      await afterRunEnded(actor.userId, runId)
      if (stale) {
        await provider.kill(stale, actor.userId)
        await settleE2BAwakeInterval(actor.userId, stale)
        await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId: stale, operationId: machine.operationId })
      }
      throw new ComputerError(409, 'Thread stopped')
    }
    if (retainedSandboxId && !refreshRuntime && again?.status !== 'queued') throw new ComputerError(409, 'Retained task runtime is no longer queued')
    await client.query('COMMIT')
    // A fresh bare official image recovered before registration may never have
    // received its worker. Re-run the receipt-verified installer only for that
    // narrow unbound allocation; additive images already carry a pinned worker.
    if (reconnectAllocation && !machine.environmentSnapshotId && isOfficialE2BTemplate(machine.snapshotId)) {
      refreshPhase = timings.next('bootstrap_worker')
      await bootstrapOfficialInstance(sandbox, machine.snapshotId)
    }
    if (portableWorkspace) {
      const receipt = await stageE2BTaskWorkspace(sandbox, runId, portableWorkspace, AbortSignal.timeout(120_000))
      const staged = await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceRestorePending')||jsonb_build_object('portableWorkspaceRestore',$5::jsonb)
        WHERE "runId"=$1 AND "workerLeaseId"=$2 AND "operationId"=$3 AND "sandboxId"=$4 AND state<>'ended'`,
      [runId, leaseId, machine.operationId, sandbox.sandboxId, JSON.stringify(receipt)])
      if (!staged.rowCount) throw new ComputerError(409, 'Portable task workspace provisioning changed')
    }
    if (!standalone && !machine.sandboxId && !repositoryTask && threadMachineTemplateKind(machine) && run.repoPath === botWorkspacePath(run.runtimeBotId)) {
      // A fresh official instance never inherits the parent Bot's files. Give
      // its registered private workspace a Git base before the daemon starts.
      await initializeBotWorkspace(sandbox, run.runtimeBotId)
    }
    refreshPhase = timings.next('runtime_configuration')
    const deviceId = machine.deviceId ?? randomUUID()
    const repoId = machine.repoId ?? randomUUID()
    const credential = `orv_${randomBytes(32).toString('base64url')}`
    const origin = new URL(readEnv('MIKKA_CLOUD_WORKER_URL') ?? '')
    if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Worker unavailable')
    const expectedSha = readEnv('MIKKA_CLOUD_WORKER_SHA')
    const handoff = `/run/mikka-viewer/thread-${leaseId}.json`
    const directory = '/home/user/.mikka/worker'
    const publish = `install -o user -g user -m 600 ${handoff} /home/user/.mikka/bootstrap.next && install -o user -g user -m 600 ${handoff}.run /home/user/.mikka/initial-run.next && mv /home/user/.mikka/initial-run.next /home/user/.mikka/initial-run.json && install -o user -g user -m 600 ${handoff}.claude /home/user/.mikka/anonymous-claude.next && mv /home/user/.mikka/anonymous-claude.next /home/user/.mikka/anonymous-claude.json && install -o user -g user -m 600 ${handoff}.codex /home/user/.mikka/anonymous-codex.next && mv /home/user/.mikka/anonymous-codex.next /home/user/.mikka/anonymous-codex.json && mv /home/user/.mikka/bootstrap.next /home/user/.mikka/bootstrap.json && unlink ${handoff} && unlink ${handoff}.run && unlink ${handoff}.claude && unlink ${handoff}.codex`
    const publicationCommand = standalone ? fencedPublication(publish, reservation.rows[0].epoch) : publish
    let registrationWaiting = false, phaseOutput = ''
    const onRegistrationOutput = (chunk: string) => {
      phaseOutput = (phaseOutput + chunk).slice(-1024)
      if (!registrationWaiting && phaseOutput.includes(REGISTRATION_WAITING)) {
        registrationWaiting = true
        refreshPhase = timings.next('worker_register')
      }
    }
    // Version verification and viewer startup are independent. Hosted runs no
    // longer use Docker; never pull its obsolete image on the critical path.
    // A repository task's machine (claude or codex template) has no desktop.
    refreshPhase = timings.next('read_worker')
    const [sourceSha] = await Promise.all([
      (repositoryTask && anonymousFreshMachine && !refreshRuntime && !retainedSandboxId && !exactQuestionMachine &&
        expectedSha && /^[a-f0-9]{40}$/.test(expectedSha) && typeof sandbox.commands.streamInput === 'function'
        ? openWorkerBootstrapBroker(sandbox, {
          runId, leaseId, workerSha: expectedSha, handoff, directory,
          prepare: `install -d -o user -g user -m 700 /home/user/.mikka ${directory}`,
          publish: publicationCommand, wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`,
          wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
          start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`,
          timeoutMs: 40_000, registrationTimeoutMs: 30_000,
        }, { ...runtimeRequestOptions(refreshBudget), onStdout: onRegistrationOutput }).then(broker => {
          workerBroker = broker
          return broker.sourceSha
        })
        : sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root', ...runtimeRequestOptions(refreshBudget) }).then(value => value.trim())
      ).catch(error => { parallelFailurePhase ??= 'read_worker'; throw error }),
      repositoryTask || standalone ? undefined : installComputerRuntime(sandbox, refreshBudget).catch(error => { parallelFailurePhase ??= 'install_computer'; throw error }),
    ])
    refreshPhase = timings.next('verify_worker')
    const upgradeQuestion = exactQuestionMachine && run.status === 'queued' && !run.startedAt && !run.sessionId &&
      !run.stopRequestedAt && (!run.leaseExpiresAt || new Date(run.leaseExpiresAt).getTime() <= Date.now())
    const officialKind = threadMachineTemplateKind(machine)
    upgradeRetainedRuntime = Boolean(!refreshRuntime && (retainedSandboxId || upgradeQuestion) && expectedSha && sourceSha !== expectedSha && officialKind)
    if (refreshRuntime || upgradeRetainedRuntime) {
      if (upgradeRetainedRuntime && upgradeQuestion) {
        // Same VM, native CLI data and child. Only an idle Mikka worker moves
        // to the published release; a claimed continuation keeps its process.
        refreshDeadline = Date.now() + 240_000
        refreshBudget = budgetUntil(refreshDeadline)
        refreshPhase = timings.next('stage_admission')
        await client.query('BEGIN')
        await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${refreshBudget(5_000)}ms`])
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
        questionRuntimeUpgrade = await lockQuestionRuntimeUpgrade(client, actor, runId, run.questionContinuation.questionId)
        const { rows: [current] } = await client.query('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])
        if (!current || current.status !== 'queued' || current.startedAt || current.sessionId || current.stopRequestedAt ||
          (current.leaseExpiresAt && new Date(current.leaseExpiresAt).getTime() > Date.now())) throw new ComputerError(409, 'Original question runtime is busy')
        await revalidateExecutionIdentity(client, current)
        const fenced = await client.query(`UPDATE thread_machines m SET state=CASE WHEN state='running' THEN 'error' ELSE state END
          WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."deviceId"=$5
            AND m."workerLeaseId"=$6 AND m."workerLeaseUntil">now() AND m.state<>'ended'
            AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=m."deviceId" AND active.id<>$1
              AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) RETURNING m."runId"`,
        [runId, actor.userId, actor.workspaceId, sandbox.sandboxId, machine.deviceId, leaseId])
        if (!fenced.rowCount) throw new ComputerError(409, 'Original question runtime is busy or its ownership changed')
        await client.query('COMMIT')
      }
      const maintenance = async (action: 'switch' | 'rollback', release: Awaited<ReturnType<typeof stageOfficialWorkerRelease>>, budget = refreshBudget) => {
        await client.query('BEGIN')
        try {
          if (budget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${budget(5_000)}ms`])
          // The cloud claim path uses this same lock: staging happens before it;
          // only the bounded stop/switch window blocks new claims.
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
          if (unclaimedQuestionRecovery && action === 'switch') await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId, unclaimedQuestionRecovery)
          if (questionRuntimeUpgrade) await lockQuestionRuntimeUpgrade(client, actor, runId, run.questionContinuation.questionId, questionRuntimeUpgrade)
          const { rows: [maintenanceRun] } = await client.query('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])
          if (upgradeRetainedRuntime) {
            if (!maintenanceRun || maintenanceRun.status !== 'queued' || maintenanceRun.stopRequestedAt ||
              (maintenanceRun.leaseExpiresAt && new Date(maintenanceRun.leaseExpiresAt).getTime() > Date.now())) throw new ComputerError(409, 'Retained task runtime is no longer queued')
            if (action === 'switch') await revalidateExecutionIdentity(client, maintenanceRun)
          }
          const held = await client.query(`SELECT 1 FROM thread_machines m JOIN devices d ON d.id=m."deviceId" AND d."ownerId"=m."ownerId" AND d.kind='cloud' AND (d.enabled=true OR $8::boolean)
            WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."deviceId"=$5
              AND m."workerLeaseId"=$6 AND m."workerLeaseUntil">now() AND m.state<>'ended'
              AND NOT EXISTS(SELECT 1 FROM agent_runs active WHERE active."deviceId"=m."deviceId" AND active."userId"=m."ownerId"
                AND (NOT $7::boolean OR active.id<>$1) AND active.status NOT IN ('succeeded','failed','stopped','cancelled')) FOR UPDATE OF m`,
            [runId,actor.userId,actor.workspaceId,sandbox.sandboxId,machine.deviceId,leaseId,upgradeRetainedRuntime,
              Boolean(unclaimedQuestionRecovery && unclaimedRuntimeSwitchStarted && action === 'rollback')])
          if (!held.rowCount) throw new ComputerError(409, 'Task runtime is busy or its ownership changed')
          if (unclaimedQuestionRecovery && action === 'switch') unclaimedRuntimeSwitchStarted = true
          await switchOfficialWorkerRelease(sandbox, release, {deviceId:machine.deviceId,workspaceId:actor.workspaceId,operationId:leaseId}, action, undefined, budget)
          await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1 AND "userId"=$2', [machine.deviceId,actor.userId])
          await client.query('COMMIT')
        } catch(error) { await client.query('ROLLBACK'); throw error }
      }
      refreshPhase = timings.next('stage_admission')
      if (unclaimedQuestionRecovery) {
        await client.query('BEGIN')
        await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${refreshBudget!(5_000)}ms`])
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
        await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId, unclaimedQuestionRecovery)
        await client.query('COMMIT')
      }
      // Refuse busy/foreign machines before fetching or building any release.
      const idle = await pool.query(`SELECT 1 FROM thread_machines m JOIN agent_runs current ON current.id=m."runId" AND current."userId"=m."ownerId"
        WHERE m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."workerLeaseId"=$5 AND m."workerLeaseUntil">now() AND m.state<>'ended'
          AND (NOT $6::boolean OR (current.status='queued' AND current."stopRequestedAt" IS NULL AND (current."leaseExpiresAt" IS NULL OR current."leaseExpiresAt"<=now())))
          AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r."deviceId"=m."deviceId" AND r."userId"=m."ownerId"
            AND (NOT $6::boolean OR r.id<>$1) AND r.status NOT IN ('succeeded','failed','stopped','cancelled'))`, [runId,actor.userId,actor.workspaceId,sandbox.sandboxId,leaseId,upgradeRetainedRuntime])
      if (!idle.rowCount) throw new ComputerError(409, 'Task runtime is busy')
      refreshPhase = timings.next('stage_release')
      if (!officialKind) throw new ComputerError(409, 'Verified cloud template required')
      const release = await stageOfficialWorkerRelease(sandbox,officialKind,sourceSha,runtimeEnv(),undefined,refreshBudget)
      runtimeRollback = async () => {
        // Staging alone did not switch the worker. Once a switch may have
        // started, restore under this lease even if its answer/permission was
        // revoked; forward work still revalidates the full question receipt.
        if (!unclaimedQuestionRecovery || unclaimedRuntimeSwitchStarted) await maintenance('rollback',release,budgetUntil(Date.now()+30_000))
      }
      refreshPhase = timings.next('switch_release')
      await maintenance('switch',release)
      verifyRefreshedRuntime = () => switchOfficialWorkerRelease(sandbox,release,{deviceId:machine.deviceId,workspaceId:actor.workspaceId,operationId:leaseId},'verify',undefined,refreshBudget)
    } else if (!expectedSha || sourceSha !== expectedSha) throw new Error('Worker version mismatch')
    refreshPhase = timings.next('read_refreshed_worker')
    const refreshedSha = refreshRuntime || upgradeRetainedRuntime
      ? (await sandbox.files.read('/opt/mikka/worker-source-sha',{user:'root',...runtimeRequestOptions(refreshBudget)})).trim()
      : sourceSha
    refreshPhase = timings.next('verify_refreshed_worker')
    if (!expectedSha || refreshedSha!==expectedSha) throw new Error('Worker version mismatch')
    // Every computer action runs through lease-driver.py, which needs display :1 and its lease.
    // A snapshot boots with neither, and a resumed one may hold a lease from an older policy.
    refreshPhase = timings.next('start_desktop')
    if (!repositoryTask && !standalone) await startThreadDesktop(pool, actor, runId, leaseId, sandbox, desktop, refreshBudget)
    refreshPhase = timings.next('credential_bootstrap')
    await client.query('BEGIN')
    if (refreshBudget) await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [`${refreshBudget(5_000)}ms`])
    if (unclaimedQuestionRecovery) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId, unclaimedQuestionRecovery)
    }
    if (questionRuntimeUpgrade) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      await lockQuestionRuntimeUpgrade(client, actor, runId, run.questionContinuation.questionId, questionRuntimeUpgrade)
    }
    // Provision and end both lock the parent run before its machine.
    const current = (await client.query(refreshRuntime
      ? 'SELECT *,"stopRequestedAt"::text AS "registrationStopRequestedAt" FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE'
      : 'SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])).rows[0]
    const activeLease = await client.query('SELECT 1 FROM thread_machines WHERE "runId"=$1 AND "workerLeaseId"=$2 AND state<>\'ended\' FOR UPDATE', [runId, leaseId])
    if (!activeLease.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    if (questionRuntimeUpgrade && (current.status !== 'queued' || current.startedAt || current.sessionId || current.stopRequestedAt ||
      (current.leaseExpiresAt && new Date(current.leaseExpiresAt).getTime() > Date.now()))) throw new ComputerError(409, 'Original question runtime is busy')
    if (exactQuestionMachine && current.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
    if (retainedSandboxId && !refreshRuntime) {
      if (current.status !== 'queued' || current.stopRequestedAt || (current.leaseExpiresAt && new Date(current.leaseExpiresAt).getTime() > Date.now())) throw new ComputerError(409, 'Retained task runtime is no longer queued')
      await revalidateExecutionIdentity(client, current)
    }
    if (refreshRuntime) {
      // Maintenance preserves the terminal run. It does not claim a new
      // continuation or borrow the active-worker shortcut used by a wake.
      if (!['succeeded','failed','stopped','cancelled'].includes(current.status) ||
        current.status !== run.status || current.registrationStopRequestedAt !== run.registrationStopRequestedAt ||
        (exactQuestionMachine && (current.status !== 'failed' || current.sessionId !== run.sessionId))) throw new ComputerError(409, 'Task runtime is busy or its ownership changed')
    } else if (exactQuestionMachine && current.status !== 'queued') {
      if (!['preparing','running','waiting_input'].includes(current.status) || !current.leaseExpiresAt || new Date(current.leaseExpiresAt).getTime()<=Date.now()) throw new ComputerError(409,'Question continuation unavailable')
      await client.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2',[runId,leaseId])
      await client.query('COMMIT'); return { runId, state: 'running' }
    }
    let definition = current.agentDefinition
    const admission = definition?.repositoryAdmission
    if (current.status === 'queued' && admission) {
      if ((admission.workspaceId != null && (admission.workspaceId !== current.workspaceId || current.workspaceId !== actor.workspaceId)) ||
        !matchesRepositoryAdmission(admission, {
        userId: actor.userId, issueId: current.issueId, deviceId: current.deviceId, agentId: current.agentId,
        remoteKey: run.repoPath, remoteUrl: run.remoteUrl, targetBranch: admission.targetBranch,
        workspaceId: admission.workspaceId,
        workspaceLinked: admission.workspaceLinked, requestEventId: admission.requestEventId,
      })) throw new ComputerError(409, 'Repository authority unavailable')
      // Host-owned relocation changes the executor, never the admitted repository or branch.
      definition.repositoryAdmission = { ...admission, deviceId }
    }
    // Preserve five writes and their order inside this existing transaction.
    // The new token remains private until commit and bootstrap publication.
    const issuedCredential = await prepareThreadRegistration(client, {
      runId, deviceId, repoId, ownerId: actor.userId, workspaceId: actor.workspaceId,
      repoPath: run.repoPath, baseBranch: run.baseBranch, verifyCommand: run.verifyCommand, remoteUrl: run.remoteUrl,
      tokenId: randomUUID(), tokenSha256: createHash('sha256').update(credential).digest('hex'),
    })
    definition = await rebindExecutionDevice(client, { ...current, agentDefinition: definition }, deviceId)
    await client.query('UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,"agentDefinition"=COALESCE($5::jsonb,"agentDefinition") WHERE id=$1 AND "userId"=$4 AND status=\'queued\'', [runId, deviceId, repoId, actor.userId, definition ? JSON.stringify(definition) : null])
    // The host relocates a check to its dedicated machine before claim. Its
    // candidate remains fixed; only execution placement changes.
    await client.query(`UPDATE factory_attempts SET output=jsonb_set(jsonb_set(output,'{check,deviceRepoId}',to_jsonb($2::text)),'{check,environment}',to_jsonb($3::text))
      WHERE "runId"=$1 AND stage IN ('review','verify') AND output ? 'check'`, [runId, repoId, `device:${deviceId}`])
    await client.query('COMMIT')
    // Publishing bootstrap wakes an existing preloader before the explicit start
    // command. Count only this credential's use since its handoff began.
    refreshPhase = timings.next('publish_bootstrap')
    const handoffStartedAt = issuedCredential.now as Date
    const protectionBypass = vercelPreviewProtectionBypass(origin.toString())
    const bootstrap = JSON.stringify({ deviceId, workspaceId: actor.workspaceId, credential, server: origin.toString(),
      traceContext: captureTraceContext({ runId }), tracing: daemonTraceSettings(),
      ...(protectionBypass ? { protectionBypass } : {}) })
    // Keep the strict bootstrap schema readable by old workers during rollout
    // and rollback. This optional locator binds to the same one-use bytes; it
    // carries no assignment or usable credential. String multipart is one RPC.
    const initialRun = refreshRuntime ? '' : JSON.stringify({ version: 1, runId, bootstrapSha256: createHash('sha256').update(bootstrap).digest('hex') })
    const hint = anonymousStartupHint({
      freshTask: firstAnonymousTask({ created: anonymousFreshMachine, refresh: refreshRuntime, retained: Boolean(retainedSandboxId), question: exactQuestionMachine }, current),
      runId, bootstrap, kind: current.kind, repository: run.repoPath, definition, userId: actor.userId, botId: current.botId,
    })
    const uploads = [
      { path: handoff, data: bootstrap }, { path: `${handoff}.run`, data: initialRun },
      { path: `${handoff}.claude`, data: definition?.harness === 'claude_code' ? hint : '' },
      { path: `${handoff}.codex`, data: definition?.harness === 'codex' ? hint : '' },
    ]
    if (workerBroker?.active) workerBroker.assertAwaitingUpload()
    await sandbox.files.write(uploads, { user: 'root', useOctetStream: false, ...runtimeRequestOptions(refreshBudget) })
    if (standalone && !refreshRuntime) {
      // Upload can outlive the reservation. Check both publication paths
      // before either one can wake a daemon that has already been replaced.
      const publication = new PgDialect().sqlToQuery(sql`SELECT 1 FROM thread_machines m
        JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId"
        WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
          AND m."sandboxId"=${sandbox.sandboxId} AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">clock_timestamp()
          AND m.state<>'ended' AND m."deviceId"=${deviceId} AND m."repoId"=r."deviceRepoId" AND r."deviceId"=m."deviceId"
          AND r.status='queued' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL`)
      if (!(await client.query(publication.sql, publication.params)).rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
    // The foreground command must finish the atomic publication before waking
    // the existing watcher as user. Keep credential bytes in the file upload,
    // never in this command/argv/env. Only an acknowledged signal skips the
    // redundant remote start; absent/old preloaders keep the original fallback.
    refreshPhase = timings.next('start_worker')
    try {
      // Only an acknowledged whole upload may commit on the existing stream.
      // Enter start_worker first: a fast registration push may arrive in send().
      if (workerBroker?.active) await workerBroker.commit(uploads, {
        deviceId, workspaceId: actor.workspaceId, tokenSha256: createHash('sha256').update(credential).digest('hex'),
      })
      const publication = workerBroker?.active ? await workerBroker.result : await sandbox.commands.run(`install -d -o user -g user -m 700 /home/user/.mikka ${directory} && ${registrationCommand({
        directory, deviceId, workspaceId: actor.workspaceId, workerSha: expectedSha,
        tokenSha256: createHash('sha256').update(credential).digest('hex'),
        publish: publicationCommand, wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`,
        wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
        // The detached fallback retains the original sandbox log, without
        // keeping this foreground wait's stdout/stderr pipes open.
        start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`,
        timeoutMs: refreshBudget ? refreshBudget(30_000) : 30_000,
      })}`, { user: 'root', ...runtimeCommandOptions(40_000, refreshBudget), onStdout: onRegistrationOutput })
      const messages = publication.stdout.split('\n')
      if (messages.includes(REGISTRATION_LEGACY)) {
        // Rolling deployments/rollback can still select a legitimate old worker.
        // Only absence of its release-bound capability retains the original
        // polling path; no timeout probing or extra queries on new workers.
        registrationWaiting = true
        refreshPhase = timings.next('worker_register')
        const deadline = Math.min(Date.now() + 30_000, refreshDeadline ?? Infinity)
        const registration = await subscribeShared(pool, DEVICE_REGISTRATION_CHANNEL, [deviceId]).catch(() => null)
        let ready = false
        try {
          do {
            refreshBudget?.(1)
            registration?.reset()
            ready = Boolean((await pool.query('SELECT 1 FROM devices d JOIN device_tokens t ON t."boundDeviceId"=d.id WHERE d.id=$1 AND d."ownerId"=$2 AND d."lastSeenAt">=$3 AND t."tokenHash"=$4 AND t."revokedAt" IS NULL AND t."lastUsedAt">=$3',
              [deviceId, actor.userId, handoffStartedAt, createHash('sha256').update(credential).digest('hex')])).rowCount)
            if (ready) break
            const remaining = deadline - Date.now()
            if (remaining <= 0) break
            if (!registration || registration.lost) await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
            else await registration.next(remaining)
          } while (!ready && Date.now() < deadline)
        } finally { registration?.close() }
        if (!ready) throw new Error('Thread worker did not register')
      } else if (!messages.includes(REGISTRATION_COMPLETE)) throw new Error('Thread worker did not register')
      // A transport may coalesce stdout until completion. Keep every phase;
      // its wait then remains in start_worker, never outside the parent clock.
      if (!registrationWaiting) refreshPhase = timings.next('worker_register')
    } catch (error) {
      if (!registrationWaiting) throw error
      const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
      await saveWorkerTail(pool, runId, await readWorkerTail(async () => sandbox), mask, refreshRuntime ? undefined : 'Thread worker did not register').catch(() => undefined)
      throw new Error('Thread worker did not register', { cause: error })
    }
    await workerBroker?.close()
    refreshPhase = timings.next('verify_runtime')
    if (verifyRefreshedRuntime) await verifyRefreshedRuntime()
    refreshPhase = timings.next('finish')
    refreshBudget?.(1)
    const finished = await finishThreadRegistration(client, runId, leaseId, deviceId,
      createHash('sha256').update(credential).digest('hex'), handoffStartedAt,
      refreshRuntime ? { status: current.status, stopRequestedAt: current.registrationStopRequestedAt } : undefined)
    if (!finished.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    taskActivityChanged(pool, runId)
    await runChanged(pool, runId)
    logThreadLifecycle(finished.rows[0], { phase: finished.rows[0].lifecycle.phase, reason: finished.rows[0].lifecycle.phase, provider: 'running', deadline: Date.now(), computeSeconds: finished.rows[0].computeSeconds })
    return { runId, state: 'running', registeredStandalone: standalone && !refreshRuntime }
    }, run.agentDefinition?.traceContext)
  } catch (error) {
    await client.query('ROLLBACK')
    // A retained-machine stop is already the committed outcome, not a start
    // failure. Do not overwrite stoppedBeforeClaim or retire the filesystem.
    if (retainedStopAcknowledged) throw error
    // Capture the rejecting branch before cleanup and the start wrapper hide
    // it. Admission can fail before the exact-question flag is available.
    // Only the existing bounded classifications are logged; no run history or
    // original VM/session is changed by these diagnostics.
    logRuntimeRefreshFailure(runId, parallelFailurePhase ?? refreshPhase, error, undefined,
      refreshRuntime || upgradeRetainedRuntime ? 'refresh' : 'start')
    if (preparingEnvironment) {
      const { failE2BEnvironmentPreparation } = await import('../project-resources/cloudflare-environment-snapshot')
      await failE2BEnvironmentPreparation(client, actor, runId, leaseId).catch(() => undefined)
    }
    // Abort this lease's unpublished broker before start-failure recovery.
    // Preserve the primary admission/upload/registration failure if transport cleanup also fails.
    await workerBroker?.close().catch(() => undefined)
    // A placement change can invalidate the locked target after preflight.
    // No provisioning lease was acquired, so there is nothing to clean up.
    if (isProjectExecutionRefusal(error) && !reservedStartLease) throw error
    if (runtimeRollback) {
      try { await runtimeRollback() } catch (rollbackError) { logRuntimeRefreshFailure(runId, 'rollback', rollbackError) }
    }
    if (refreshRuntime) await pool.query(`UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "ownerId"=$2 AND "workerLeaseId"=$3 AND state<>'ended'`,[runId,actor.userId,leaseId]).catch(()=>undefined)
    else if (exactQuestionMachine) await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2',[runId,leaseId]).catch(()=>undefined)
    else if (retainedSandboxId || (typeof startMode === 'object' && reservedStartLease)) {
      const failedSandboxId = retainedSandboxId ?? (startMode && typeof startMode === 'object' ? startMode.sandboxId ?? null : null)
      const observedClosed = await (async () => {
        const machine = (await pool.query<{ issueId: string | null }>('SELECT "issueId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "sandboxId"=$4 AND "workerLeaseId"=$5',
          [runId, actor.userId, actor.workspaceId, failedSandboxId, leaseId])).rows[0]
        if (!machine?.issueId) return false
        const [{ issueForUser }, { drizzle }] = await Promise.all([import('../issue-access'), import('drizzle-orm/node-postgres')])
        const issue = await issueForUser(actor.userId, machine.issueId, true, drizzle(pool), { withoutBody: true })
        return !issue || ['done', 'canceled', 'duplicate'].includes(issue.status) || Boolean(issue.content?.attrs?.mikka?.deletedAt)
      })().catch(() => false)
      const startFailures = `LEAST(COALESCE(${jsonbSafeIntSql('m.lifecycle','startFailures')},0)+1,16)`
      const retryDelay = `LEAST(300000,5000*POWER(2,LEAST((${startFailures})-1,6)))`
      await pool.query(`UPDATE thread_machines m SET state=CASE WHEN EXISTS(SELECT 1 FROM agent_runs qr WHERE qr.id=m."runId" AND qr.status='queued'
        AND (qr."leaseExpiresAt" IS NULL OR qr."leaseExpiresAt"<=now())) THEN 'error' ELSE m.state END,
        "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,
        lifecycle=(m.lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','start_failed','owner','run-recovery','startFailures',${startFailures},
          'observedStatus',observer.status,'observedStop',(observer."stopRequestedAt" IS NOT NULL),'observedClosed',(m."issueId" IS NOT NULL AND $6::boolean)),
        "lifecycleAt"=now()+(${retryDelay})::double precision*interval '1 millisecond'
        FROM agent_runs observer
        WHERE observer.id=m."runId" AND m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."workerLeaseId"=$5 AND m.state<>'ended'`,
        [runId,actor.userId,actor.workspaceId,failedSandboxId,leaseId,observedClosed]).catch(()=>undefined)
      throw Object.assign(new RetainedTaskMachineUnavailable(), { cause: error })
    }
    else if (reservedStartLease && error && typeof error === 'object') {
      failedThreadStarts.set(error, Object.freeze({ userId: actor.userId, workspaceId: actor.workspaceId, runId, leaseId }))
    }
    throw error
  } finally {
    await portableTransfer.archive?.stream.cancel().catch(() => undefined)
    timings.end()
    client.release()
  }
}

export async function threadMachineAction(pool: Pool, actor: Actor, runId: string, action: 'pause' | 'resume' | 'end' | 'refresh_runtime', expectedFence?: ThreadMachineFence) {
  const machine = (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [runId, actor.userId, actor.workspaceId])).rows[0]
  if (!machine || (machine.state === 'ended' && action !== 'end')) throw new ComputerError(404, 'Thread unavailable')
  if (action === 'refresh_runtime') return ensureThreadMachine(pool,actor,runId,threadMachineProvider,threadDesktop,true)
  if (action === 'end') {
    // Fence provisioning and revoke any existing token before provider I/O.
    // Retain the sandbox ID so a failed or lost kill response can be retried.
    const client = await connectForCommitEffects(pool)
    let sandboxId: string | null
    let filesystemSnapshotId: string | null = null
    let creationPending: boolean
    let hosted: boolean
    let operationId: string | null
    let wasPaused: boolean
    let epoch: number
    try {
      await client.query('BEGIN')
      // Task edits lock the task before their runs. Keep that order while
      // validating automatic retirement, so reopening cannot race a kill.
      const issue = expectedFence?.requireClosedTask && machine.issueId
        ? (await client.query('SELECT status,content FROM issues WHERE id=$1 FOR SHARE', [machine.issueId])).rows[0]
        : undefined
      const lockedRun = (await client.query('SELECT status,report FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [runId, actor.userId])).rows[0]
      const locked = (await client.query('SELECT "sandboxId","deviceId","operationId","snapshotId","workerLeaseId","workerLeaseUntil",epoch,state,"filesystemSnapshotId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
      if (!locked) throw new ComputerError(404, 'Thread unavailable')
      if (expectedFence && (locked.epoch !== expectedFence.epoch || locked.sandboxId !== expectedFence.sandboxId)) {
        await client.query('COMMIT')
        return { runId, state: locked.state }
      }
      if (expectedFence?.requireClosedTask && (!machine.issueId || (issue && !['done', 'canceled', 'duplicate'].includes(issue.status) && !issue.content?.attrs?.mikka?.deletedAt))) {
        await client.query('COMMIT')
        return { runId, state: locked.state }
      }
      if (expectedFence?.requireArchived) {
        const proof = lockedRun?.report?.safePoint
        const checkpoint = (await client.query('SELECT "takenAt","unavailableReason" FROM run_checkpoints WHERE "runId"=$1 AND "userId"=$2', [runId, actor.userId])).rows[0]
        const checkpointAt = typeof proof?.checkpointTakenAt === 'string' ? new Date(proof.checkpointTakenAt).getTime() : NaN
        const observedAt = typeof proof?.observedAt === 'string' ? new Date(proof.observedAt).getTime() : NaN
        if (!['succeeded', 'failed', 'stopped', 'cancelled'].includes(lockedRun?.status) || proof?.session !== 'exited' || proof.checkpoint !== 'ready' ||
          !checkpoint || checkpoint.unavailableReason || !Number.isFinite(checkpointAt) || !Number.isFinite(observedAt) ||
          checkpointAt !== new Date(checkpoint.takenAt).getTime() || observedAt < checkpointAt || observedAt > Date.now()) {
          await client.query('COMMIT')
          return { runId, state: locked.state }
        }
      }
      sandboxId = locked.sandboxId
      filesystemSnapshotId = locked.filesystemSnapshotId
      epoch = locked.epoch
      hosted = locked.snapshotId === hostedSnapshot
      operationId = locked.operationId
      wasPaused = locked.state === 'paused'
      creationPending = !sandboxId && Boolean(locked.workerLeaseId || locked.workerLeaseUntil)
      const stopped = await client.query(`UPDATE agent_runs SET status='stopped',"stopRequestedAt"=COALESCE("stopRequestedAt",now()),"finishedAt"=COALESCE("finishedAt",now())
        WHERE id=$1 AND "userId"=$2 AND status NOT IN ('succeeded','failed','stopped','cancelled') RETURNING id`, [runId, actor.userId])
      if (stopped.rowCount) { await runListChanged(client, runId); await runChanged(client, runId) }
      await client.query(`UPDATE thread_machines SET state='ended',"endedAt"=COALESCE("endedAt",now()),"computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),
        "runningSince"=NULL,"workerLeaseId"=NULL,"workerLeaseUntil"=CASE WHEN $2 THEN COALESCE("workerLeaseUntil",now()) ELSE NULL END,
        "lifecycleAt"=CASE WHEN "sandboxId" IS NOT NULL OR $2 THEN now()+interval '30 seconds' ELSE NULL END,
        lifecycle=lifecycle||jsonb_build_object('phase','retire_requested','owner','run-recovery') WHERE "runId"=$1`, [runId, creationPending])
      // An adopted old row has given up its sandbox; its historical device ID
      // belongs to the new stage now. Only the machine still owning a sandbox
      // (or an in-flight creation) can revoke/retire that device.
      if (sandboxId || creationPending) {
        await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1', [locked.deviceId])
        await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=$1 AND "ownerId"=$2 AND kind=\'cloud\'', [locked.deviceId, actor.userId])
      }
      armDueTimerAfterCommit(client, 'run-recovery')
      await runChanged(client, runId)
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    // This is a terminal write outside the daemon completion path: finalize a
    // bound Factory task after commit. Flag-gated, idempotent, never throws.
    await afterRunEnded(actor.userId, runId)
    if (creationPending && !hosted) throw new ComputerError(409, 'Thread creation cleanup pending')
    // Run end has fenced new captures. Preserve existing recordings before
    // destroying the dedicated filesystem that still holds their bytes.
    const { screenCaptures } = await import('@/lib/captures/screen')
    if (!hosted) await screenCaptures.stopRunRecordings([runId])
    // A running machine's last output is kept before the kill (a parked one kept it when it paused).
    // Best effort and bounded: reading never blocks the kill.
    if (sandboxId && !wasPaused && !hosted) await keepTailBeforeKill(pool, actor, runId, sandboxId)
    try {
      if (hosted && operationId && (sandboxId || creationPending)) await releaseOwnedCloudflareTaskMachine(pool,actor,runId,operationId)
      else if (!hosted && sandboxId) {
        await threadMachineProvider.kill(sandboxId, actor.userId).catch(error => { if (!sandboxGone(error)) throw error })
        await settleE2BAwakeInterval(actor.userId, sandboxId)
      }
      const retired = await pool.query(`UPDATE thread_machines SET "sandboxId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=NULL,
        lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','retired','owner','run-recovery','failures',0)
        WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND state='ended'
          AND "sandboxId" IS NOT DISTINCT FROM $5::text RETURNING "computeSeconds"`, [runId, actor.userId, actor.workspaceId, epoch, sandboxId])
      if (retired.rowCount) taskActivityChanged(pool, runId)
      if (retired.rowCount) logThreadLifecycle({ runId, issueId: machine.issueId, sandboxId, epoch }, { phase: 'retired', provider: sandboxId ? 'kill_ack' : 'not_observed', deadline: null, computeSeconds: retired.rows[0].computeSeconds })
      // The VM is gone; a task-owned snapshot has no remaining reader once the
      // task is closed or the run is ended.
      if (retired.rowCount && filesystemSnapshotId) await releaseEndedThreadSnapshot(pool, actor, runId, filesystemSnapshotId)
    } catch (error) {
      await pool.query(`UPDATE thread_machines SET "lifecycleAt"=now()+interval '30 seconds',
        lifecycle=lifecycle||jsonb_build_object('phase','retire_failed','owner','run-recovery')
        WHERE "runId"=$1 AND "sandboxId" IS NOT DISTINCT FROM $2::text AND epoch=$3 AND state='ended'`, [runId, sandboxId, epoch])
        .catch(() => { /* The committed retirement intent survives a lost DB response. */ })
      armDueTimerSoon('run-recovery')
      throw error
    }
    return { runId, state: 'ended' }
  }
  if (action === 'resume') return ensureThreadMachine(pool, actor, runId)
  if (!machine.sandboxId) throw new ComputerError(409, 'Thread machine has not started')
  if (action === 'pause') {
    await parkThreadMachine(pool, actor, runId, undefined, undefined, undefined, { ...expectedFence,
      epoch: expectedFence?.epoch ?? machine.epoch, sandboxId: expectedFence?.sandboxId ?? machine.sandboxId, revokeReview: true })
  }
  return { runId, state: action === 'pause' ? 'paused' : machine.state }
}
