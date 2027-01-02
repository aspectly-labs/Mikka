import 'server-only'
import { bestEffortCleanup } from '@/lib/primitives/cleanup'
import { admitDirectTurn } from './factory/direct-turn-store'
import { authorizeBlueprintWorker } from './factory/blueprint-authority'
import { FactoryError } from './factory/contract'
import { drizzle } from 'drizzle-orm/node-postgres'
import { withPoolTransaction } from './db/pool-transaction'
import type { ThreadMachineStartMode } from './cloud-computer/thread-machines'
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import type { RunCheckpoint } from '@mikka/protocol/device'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { runtimeEnv } from '@/lib/env/server'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { retryWorkerDefinition } from '@/lib/agent-kit/worker'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agentRuns, devices } from '@/lib/db/schema'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent, runRetriedEvent } from '@/lib/coordinator-events'
import { revokeRunTokens } from '@/lib/mcp/worker'
import { stopRecordingsAfter } from '@/lib/captures/run-end'
import { DEVICE_STAYED_OFFLINE, LEASED_RUN_STATUSES, lostRunOutcome, MAX_RUN_ATTEMPTS, retryFields } from '@/lib/run-retry'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { resolveRunOrigin } from '@/lib/run-origin'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { ExecutionIdentityError, revalidateExecutionIdentity } from './execution-identity'
import { queuedLocalStopPredicate, standaloneRunBinding, standaloneRunBound } from './tenant-data/thread-bindings'
import { runListChanged } from './live/lists'
import { runChanged } from './live/panels'
import { withRunWorkspace } from './run-completion'
import { isProjectExecutionRefusal, withRunProjectResources } from './project-resources/run-lease'
import { serverRunFailure } from './run-failure-details'
import {
  endLostRun,
  failQueuedSubscriptionRuntime,
  failRunForDaemonUpgrade,
  recordTerminalEvent,
  type LeaseRun,
} from './run-leases-recovery'

export { failQueuedSubscriptionRuntime, failRunForDaemonUpgrade }

// Run leases on the server (ADR 0012, decision 2026-11-17-2215). A claim's
// lease lasts as long as the device session that claimed it: `connected`
// extends live leases, `disconnected` ends them (lib/device-session.ts). The
// run-recovery sweep runs `reclaimLostRuns` for each owner, so recovery does
// not depend on an open app/device (and no app or device poll does it again).

function dueForRecovery(now: Date) {
  return and(isNull(agentRuns.deletedAt), or(
    and(inArray(agentRuns.status, [...LEASED_RUN_STATUSES]), lt(agentRuns.leaseExpiresAt, now)),
    queuedLocalStopPredicate,
  ))
}

/** A bounded cron pass over persisted work, without relying on owner polling. */
export async function sweepExpiredRunLeases(now = new Date()): Promise<{ owners: number; failed: number }> {
  const owners = await db.selectDistinct({ userId: agentRuns.userId }).from(agentRuns)
    .where(dueForRecovery(now))
    .orderBy(agentRuns.userId).limit(100)
  let failed = 0
  for (const owner of owners) {
    // A reclaim that fails for this owner leaves that owner's lost runs
    // unrecovered until the next sweep, so record which owner failed. The
    // error goes in as a cause, logged by name and code only: never the raw
    // driver error and never the owner id in the message.
    try { await reclaimLostRuns(owner.userId, now) }
    catch (error) { failed++; logCodedError(new CodedError('run_lease_reclaim_failed', { cause: error }), { owner: owner.userId }) }
  }
  return { owners: owners.length, failed }
}

/** Unclaimed local work waits for its selected device. A Stop can always
 * settle that queue item, even while its device is disconnected. */
export async function reclaimLostRuns(userId: string, now = new Date()): Promise<void> {
  const lost = await db.select().from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), dueForRecovery(now)))
    .limit(20)
  for (const run of lost) await reclaimLostRun(run, now)
}

/**
 * The newest checkpoint of the attempts a retry takes over from, for a
 * machine that does not have their worktree.
 */
export async function latestCheckpoint(retryOf: string): Promise<RunCheckpoint | null> {
  // Changing providers does not spend an infrastructure retry. Bound its
  // history separately, while retaining the existing three-attempt limit.
  const maxProviderAttempts = 128, visited = new Set<string>()
  type SnapshotSource = Pick<LeaseRun, 'id' | 'retryOf' | 'userId' | 'workspaceId' | 'issueId' | 'botId' | 'deviceRepoId' | 'stopReason' | 'report'> & {
    repoOwner: string | null; repoPath: string | null; remoteUrl: string | null
    baseCommit: string | null; patch: Buffer | null; files: number | null; takenAt: Date | null; unavailableReason: string | null
  }
  let source: SnapshotSource | undefined, current: string | null = retryOf
  let providerAttempts = 0, infrastructureAttempts = 0
  while (current && !visited.has(current)) {
    visited.add(current)
    const { rows }: { rows: SnapshotSource[] } = await pool.query<SnapshotSource>(`SELECT r.id,r."retryOf",r."userId",r."workspaceId",r."issueId",r."botId",r."deviceRepoId",r."stopReason",r.report,
      repo."userId" AS "repoOwner",repo."repoPath",repo."remoteUrl",c."baseCommit",c.patch,c.files,c."updatedAt" AS "takenAt",c."unavailableReason"
      FROM agent_runs r LEFT JOIN device_repos repo ON repo.id=r."deviceRepoId"
      LEFT JOIN run_checkpoints c ON c."runId"=r.id AND c."userId"=r."userId" WHERE r.id=$1`, [current])
    const row: SnapshotSource | undefined = rows[0]
    if (!row?.workspaceId || (row.deviceRepoId && row.repoOwner !== row.userId)) break
    const origin: SnapshotSource = source ?? row
    source = origin
    if (row.userId !== origin.userId || row.workspaceId !== origin.workspaceId || row.issueId !== origin.issueId || row.botId !== origin.botId) break
    if (row.deviceRepoId !== origin.deviceRepoId && !(row.repoPath && origin.repoPath && row.repoPath === origin.repoPath &&
      repositoryBindingMatches(row.repoPath, row.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) }) &&
      repositoryBindingMatches(origin.repoPath, origin.remoteUrl, { allowFile: daemonTestMode(runtimeEnv()) }))) break
    if (row.stopReason === 'provider_failure') {
      if (++providerAttempts > maxProviderAttempts) break
      // A failed final upload invalidates any older tree, even when reached
      // through a later infrastructure retry which has no checkpoint yet.
      if (row.report?.providerCheckpoint === 'unavailable') break
    } else if (++infrastructureAttempts > MAX_RUN_ATTEMPTS) break
    if (row.baseCommit && row.patch && row.files !== null && row.takenAt) {
      return { baseCommit: row.baseCommit, patch: row.patch.toString('base64'), files: row.files, takenAt: row.takenAt.toISOString(),
        ...(row.unavailableReason ? { unavailableReason: 'too_large' as const } : {}) }
    }
    current = row.retryOf
  }
  return null
}

async function reclaimLostRun(run: LeaseRun, now: Date) {
  const { userId, workspaceId, deviceId } = run
  const identity = run.agentDefinition?.executionIdentity
  const runtime = identity?.billingAccount.runtime.kind
  const cloud = identity?.workspaceId === workspaceId &&
    (runtime === 'e2b' || runtime === 'cloudflare_sponsored')
  const standalone = cloud && workspaceId && !run.issueId && run.threadId &&
    await standaloneRunBound(pool, userId, workspaceId, run.id) === run.threadId
  const outcome = lostRunOutcome(run, standalone ? 'standalone' : cloud ? 'task' : undefined)
  if (outcome.kind === 'stopped') return endLostRun(run, now, null)
  if (outcome.kind === 'failed') return endLostRun(run, now, outcome.error)
  if (!workspaceId || !deviceId) return endLostRun(run, now, DEVICE_STAYED_OFFLINE)
  try {
    const result = await withRunWorkspace(userId, workspaceId, () => withRunProjectResources(pool, run,
      () => retryCloudRun(run, { userId, workspaceId, deviceId }, outcome.attempt, now)))
    if (result === null) await endLostRun(run, now, 'Recovery requires active membership in the original workspace.')
  } catch (error) {
    if (error instanceof ExecutionIdentityError) return endLostRun(run, now, 'Recovery requires the original execution account.')
    if (!isProjectExecutionRefusal(error)) throw error
    await endLostRun(run, now, `Recovery requires unchanged, currently authorized project resources (${error.code}). No continuation was created.`)
  }
}

async function retryCloudRun(run: LeaseRun, authority: { userId: string; workspaceId: string; deviceId: string }, attempt: number, now: Date) {
  // Observe the physical generation before waiting on the Blueprint lock.
  // Only its original owner, repository and cloud runtime may be retried.
  const source = sql`SELECT b."botId",m."operationId",m."sandboxId",m.epoch FROM computer_run_bindings b
    JOIN ${devices} d ON d.id=${authority.deviceId} AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled AND d."removedAt" IS NULL
    JOIN thread_machines m ON m."runId"=b."runId" AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=${run.id} AND b."ownerId"=${authority.userId} AND b."workspaceId"=${authority.workspaceId}
      AND (${run.botId}::uuid IS NULL OR b."botId"=${run.botId})
      AND m."deviceId"=d.id AND m."repoId"=${run.deviceRepoId} AND m."issueId" IS NOT DISTINCT FROM ${run.issueId}::uuid
      AND m.state IN ('running','paused') AND m."sandboxId" IS NOT NULL
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=${now})`
  const { rows: [machine] } = await db.execute<{ botId: string; operationId: string; sandboxId: string; epoch: number }>(source)
  if (!machine || !await authorizeBlueprintWorker(pool, { ...authority, runId: run.id }))
    return endLostRun(run, now, DEVICE_STAYED_OFFLINE)
  if (!run.issueId) {
    const { canReuseStandaloneMachine } = await import('./cloud-computer/thread-machines')
    if (!await canReuseStandaloneMachine(pool, authority, run.id, 'lease_lost')) return endLostRun(run, now, DEVICE_STAYED_OFFLINE)
  }
  const recovery = await (await import('@/lib/factory/handoff')).factoryRecoveryHandoff(pool, run, run)
  if (recovery.blocked) return endLostRun(run, now, recovery.blocked)
  const retryId = crypto.randomUUID()
  const retried = await withPoolTransaction(pool, client => withDatabaseClient(client, async () => {
    if (!await authorizeBlueprintWorker(client, { ...authority, runId: run.id })) return false
    const tx = drizzle(client)
    const [current] = await tx.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.userId, authority.userId), eq(agentRuns.workspaceId, authority.workspaceId),
        eq(agentRuns.deviceId, authority.deviceId), eq(agentRuns.agentId, run.agentId), eq(agentRuns.status, run.status),
        eq(agentRuns.attempt, run.attempt), eq(agentRuns.claimRequeues, run.claimRequeues),
        sql`${agentRuns.deviceRepoId} IS NOT DISTINCT FROM ${run.deviceRepoId}::uuid`,
        sql`${agentRuns.agentDefinition} IS NOT DISTINCT FROM ${JSON.stringify(run.agentDefinition)}::jsonb`,
        lt(agentRuns.leaseExpiresAt, now), isNull(agentRuns.stopRequestedAt),
        isNull(agentRuns.deletedAt), isNull(agentRuns.questionContinuation))).for('update')
    if (!current) return false
    const held = await tx.execute(sql`${source} AND b."botId"=${machine.botId} AND m.epoch=${machine.epoch}
      AND m."operationId"=${machine.operationId} AND m."sandboxId"=${machine.sandboxId} FOR SHARE OF b,m`)
    if (!held.rowCount) return false
    await revalidateExecutionIdentity(client, run)
    await tx.update(agentRuns)
      .set({ status: 'failed', stopReason: 'device_lost', failureDetails: serverRunFailure(run.id, now),
        error: `The cloud machine went offline. Retrying as attempt ${attempt} of ${MAX_RUN_ATTEMPTS}.`, finishedAt: now, updatedAt: now })
      .where(eq(agentRuns.id, run.id))
    await runListChanged(tx, run.id)
    await runChanged(tx, run.id)
    // The conversation is named once this commits (decision 2026-11-13-1405); a run that continues one takes its title.
    scheduleThreadTitle(tx, retryId, run.userId, 'created')
    await tx.insert(agentRuns).values({
      id: retryId, userId: run.userId, issueId: run.issueId, agentId: run.agentId, botId: run.botId, source: run.source,
      // A device retry continues the same entry; a legacy source keeps the
      // host's automatic recovery as its origin rather than guessing 'web'.
      ...resolveRunOrigin({ sourceRun: run, defaultOrigin: 'automation' }),
      agentDefinition: retryWorkerDefinition(run.agentDefinition, recovery.prompt),
      deviceId: run.deviceId, deviceRepoId: run.deviceRepoId, status: 'queued', kind: run.kind, baseBranch: run.baseBranch,
      prompt: recovery.prompt, promptTaskStart: recovery.promptTaskStart, promptTaskLength: recovery.promptTaskLength, ...retryFields(run, attempt),
      workspaceId: run.workspaceId, threadId: run.threadId,
    })
    await runListChanged(tx, retryId)
    await runChanged(tx, retryId)
    const { bindCloudMachine } = await import('./computer/queue-run')
    const sponsored = run.agentDefinition?.taskCompute?.provider === 'cloudflare' || run.agentDefinition?.taskMachine?.provider === 'cloudflare'
    await bindCloudMachine(client, authority, retryId, machine.botId, sponsored ? run.issueId : null)
    if (run.issueId) {
      const { adoptDeviceContinuation } = await import('./factory/store')
      if (await adoptDeviceContinuation(client, run.userId, run.id, retryId) !== 1) throw new FactoryError('factoryStale')
    } else await admitDirectTurn(client, retryId, run.userId, run.workspaceId)
    if (!await authorizeBlueprintWorker(client, { ...authority, runId: retryId })) throw new FactoryError('factoryStale')
    await recordCoordinatorEvent(tx, runRetriedEvent(run, { runId: retryId, attempt, maxAttempts: MAX_RUN_ATTEMPTS, movedTo: { kind: 'cloud' } }))
    return true
  }))
  if (retried) {
    await revokeRunTokens(run.id)
    stopRecordingsAfter([run.id])
    await afterRunEnded(run.userId, run.id)
    await startThreadMachine({ userId: authority.userId, workspaceId: authority.workspaceId }, retryId)
  }
}

// A workflow enqueue failure after transfer must not destroy the original
// workspace. For task-free machines, a null task alone proves no relationship.
function retainedMachine(actor: { userId: string; workspaceId: string }, runId: string) {
  return sql`SELECT 1 FROM thread_machines m
    JOIN ${agentRuns} current ON current.id=m."runId" AND current."userId"=m."ownerId"
      AND current."workspaceId"=m."workspaceId" AND current."issueId" IS NOT DISTINCT FROM m."issueId"
    WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
      AND m.state<>'ended' AND m."sandboxId" IS NOT NULL
      AND EXISTS(SELECT 1 FROM thread_machines old JOIN ${agentRuns} previous
        ON previous.id=old."runId" AND previous."userId"=old."ownerId"
        WHERE old."runId"<>m."runId" AND old."ownerId"=m."ownerId" AND old."workspaceId"=m."workspaceId"
          AND old."deviceId"=m."deviceId" AND old."repoId"=m."repoId" AND old.state='ended' AND old."sandboxId" IS NULL
          AND previous.status IN ('succeeded','failed','stopped','cancelled')
          AND (old."issueId"=m."issueId" OR (
            m."issueId" IS NULL AND old."issueId" IS NULL AND previous."issueId" IS NULL
            AND old."botId"=m."botId" AND old.lifecycle->>'phase'='transferred'
            AND previous."workspaceId"=current."workspaceId" AND previous.thread_id=current.thread_id
            AND previous.id=COALESCE(current."retryOf",current."continuesRunId")
            AND current."deviceId"=m."deviceId" AND current."deviceRepoId"=m."repoId"
          )))`
}

/** Provisions a queued cloud run; exact native continuation failures retain its original VM. */
export async function startThreadMachine(actor: { userId: string; workspaceId: string }, runId: string, startLifecycle = true, admission?: ThreadMachineStartMode) {
  try {
    await (await import('@/lib/cloud-computer/thread-machines')).ensureThreadMachine(pool, actor, runId, undefined, undefined, false, admission)
    if (startLifecycle) {
      const { start } = await import('workflow/api')
      const { threadMachineLifecycle } = await import('@/workflows/thread-machine/workflow')
      await start(threadMachineLifecycle, [actor, runId])
    }
    return { state: 'running' as const }
  } catch (error) {
    // A closed admission leaves the queued receipt with its existing owner.
    if (isProjectExecutionRefusal(error)) return { state: 'unavailable' as const, reason: 'project_resources' as const }
    const { FactoryHandoffClosed, RetainedTaskMachineUnavailable } = await import('@/lib/cloud-computer/thread-machines')
    if (error instanceof FactoryHandoffClosed) return { state: 'unavailable' as const, reason: 'factory_handoff' as const, retryAt: error.retryAt }
    if (error instanceof RetainedTaskMachineUnavailable) return { state: 'unavailable' as const, reason: 'retained_runtime' as const }
    // A concurrent durable handoff owns this run's provisioning lease. Its
    // first VM is not a failed attempt, and only that lease may finish/clean it.
    const { ComputerError, TaskWorkspaceArchiveUnavailable } = await import('@/lib/computer/store')
    if (error instanceof ComputerError && error.status === 409 && error.message === 'Thread provisioning in progress')
      return { state: 'unavailable' as const, reason: 'provisioning' as const }
    // A question continuation cannot replace its original native session VM.
    // Keep the committed answer/run and placement for the same answer's retry.
    const [continuation] = await db.select({ question: agentRuns.questionContinuation }).from(agentRuns)
      .where(and(eq(agentRuns.id,runId),eq(agentRuns.userId,actor.userId))).limit(1)
    if (continuation?.question?.requireSessionResume) return { state: 'unavailable' as const }
    // A lifecycle enqueue may fail after provisioning succeeded. Re-read the
    // committed adoption, so even that failure cannot end the task's old VM.
    const retained = await db.execute(retainedMachine(actor, runId))
    if (retained.rowCount) return { state: 'unavailable' as const, reason: 'retained_runtime' as const }
    const settled = await failUnclaimedCloudStart(actor, runId, error)
    const { PaidResourceError } = await import('./abuse/policy')
    if (settled && error instanceof PaidResourceError)
      return { state: 'unavailable' as const, reason: 'billing_refused' as const, code: error.code }
    const [failed] = await db.select({ definition: agentRuns.agentDefinition, status: agentRuns.status, error: agentRuns.error }).from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, actor.userId), eq(agentRuns.workspaceId, actor.workspaceId))).limit(1)
    const provider = failed?.definition?.taskCompute?.provider
    if (provider && failed.status === 'failed' && failed.error === taskProviderUnavailableMessage(provider))
      return { state: 'unavailable' as const, reason: 'provider_unavailable' as const, provider }
    if (failed?.status === 'failed' && failed.error === TaskWorkspaceArchiveUnavailable.code)
      return { state: 'unavailable' as const, reason: 'archive_unavailable' as const }
    if (settled) return { state: 'unavailable' as const, reason: 'startup_failed' as const }
  }
}

/** A startup error is an infrastructure failure, never an Owner stop. Commit
 * that distinction before machine cleanup invokes the Factory end hook. */
export async function failUnclaimedCloudStart(actor: { userId: string; workspaceId: string }, runId: string, error: unknown,
  missing?: { epoch: number; reconcileId: string; sandboxId: string | null; operationId: string }): Promise<boolean> {
  const { FactoryHandoffClosed, RetainedTaskMachineUnavailable, TaskComputeUnavailable, threadMachineAction, threadMachineStartFailure } = await import('@/lib/cloud-computer/thread-machines')
  const { ComputerError, TaskWorkspaceArchiveUnavailable } = await import('@/lib/computer/store')
  if (error instanceof FactoryHandoffClosed || error instanceof RetainedTaskMachineUnavailable ||
    (error instanceof ComputerError && error.status === 409 && error.message === 'Thread provisioning in progress')) return false
  const provisionFailure = threadMachineStartFailure(error)
  if (provisionFailure && (provisionFailure.userId !== actor.userId || provisionFailure.workspaceId !== actor.workspaceId || provisionFailure.runId !== runId)) return false
  const { PaidResourceError } = await import('./abuse/policy')
  const noMachine = (await import('@/lib/rule-dispatch')).machineUnavailableCard()
  const failed = await db.transaction(async tx => {
    const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, actor.userId), isNull(agentRuns.deletedAt),
      sql`EXISTS(SELECT 1 FROM computer_run_bindings b WHERE b."runId"=${agentRuns.id} AND b."ownerId"=${actor.userId} AND b."workspaceId"=${actor.workspaceId})`)).for('update')
    // A worker claim or an explicit stop owns its outcome. A failed lifecycle
    // enqueue must not turn either one into a new failure or clean its VM.
    const now = new Date()
    if (!run || run.status !== 'queued' || run.startedAt || run.sessionId || (run.stopRequestedAt && !missing) ||
      (run.leaseExpiresAt && run.leaseExpiresAt > now) || run.questionContinuation?.requireSessionResume) return null
    const { rows: [machine] } = await tx.execute(sql`SELECT "ownerId","workspaceId","workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=${runId} FOR UPDATE`)
    // An error from our own committed provision may settle that lease, but a
    // newer lease or a completed provision wins even after its lease cleared.
    // Keep the old lease until end() records unknown-create cleanup custody.
    if (provisionFailure && machine?.workerLeaseId !== provisionFailure.leaseId) return null
    if (machine && (machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
      (!provisionFailure && machine.workerLeaseUntil && new Date(String(machine.workerLeaseUntil)) > now))) return null
    // The same retention fence also covers the synchronous Coordinator path
    // and a lifecycle enqueue failure after an old task VM was adopted.
    if (missing) {
      // A second negative provider observation settles only this unclaimed
      // operation. Invalidate late registration atomically with the outcome.
      if (run.deviceTokenId || run.worktreePath || run.leaseExpiresAt || run.questionContinuation) return null
      // An empty allocation has no cleanup owner after this commit. Publish
      // retirement with the run so a crash cannot block the next follow-up.
      const retired = await tx.execute(sql`UPDATE thread_machines m SET state='ended',"endedAt"=now(),
        "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=CASE WHEN "sandboxId" IS NOT NULL THEN now() END,
        lifecycle=(lifecycle-'reconcileId'-'reconcileUntil'-'creationMissingAt')||
          jsonb_build_object('phase',CASE WHEN "sandboxId" IS NULL THEN 'retired' ELSE 'retire_requested' END)
        WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
          AND m.epoch=${missing.epoch} AND m."operationId"=${missing.operationId}
          AND m."sandboxId" IS NOT DISTINCT FROM ${missing.sandboxId}::text AND m.state='error'
          AND m.lifecycle->>'reconcileId'=${missing.reconcileId} AND m.lifecycle->>'requiresNativeExit' IS DISTINCT FROM 'true'
          AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=now()) AND m."issueId" IS NULL
          AND EXISTS (${standaloneRunBinding(actor.userId, actor.workspaceId, runId)})
          AND NOT EXISTS (SELECT 1 FROM byos_native_runs n WHERE n."runId"=m."runId")
          AND EXISTS (SELECT 1 FROM computer_run_bindings b WHERE b."runId"=m."runId"
            AND b."ownerId"=m."ownerId" AND b."workspaceId"=m."workspaceId" AND b."botId"=m."botId")
        RETURNING m."runId"`)
      if (!retired.rowCount) return null
      if (run.stopRequestedAt) {
        await tx.update(agentRuns).set({ status: 'stopped', finishedAt: now, updatedAt: now }).where(eq(agentRuns.id, runId))
        await runListChanged(tx, runId)
        await runChanged(tx, runId)
        return run
      }
    } else if ((await tx.execute(retainedMachine(actor, runId))).rowCount) return null
    const [ended] = await tx.update(agentRuns).set({ status: 'failed', pauseReason: null, resumeStatus: null,
      stopReason: 'device_lost', failureDetails: serverRunFailure(runId, now),
      error: run.error ?? (error instanceof PaidResourceError ? error.code
        : error instanceof TaskWorkspaceArchiveUnavailable ? TaskWorkspaceArchiveUnavailable.code
        : error instanceof TaskComputeUnavailable && run.agentDefinition?.taskCompute?.provider === error.provider
          ? taskProviderUnavailableMessage(error.provider) : 'The cloud machine could not start.'), finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), isNull(agentRuns.deletedAt))).returning()
    if (!ended) return null
    const event = runFinishedEvent({ ...ended, stopReason: 'device_lost', report: null })
    await recordTerminalEvent(tx, { ...event, payload: { ...event.payload, noMachine } })
    // The terminal row changed even when its durable completion event already exists.
    await runListChanged(tx, ended.id)
    await runChanged(tx, ended.id)
    return ended
  })
  if (!failed) return false
  // end() cannot overwrite this already-terminal failure. It still fences
  // provisioning and revokes/cleans only the machine that this run owns.
  if (missing?.sandboxId !== null) {
    await bestEffortCleanup(
      'run-leases.endThreadMachine',
      () => threadMachineAction(pool, actor, runId, 'end', missing),
      { runId },
    )
  }
  // Admission may have failed before any machine row existed, so do not rely
  // on cleanup to reconcile the committed failure. This hook is idempotent.
  await afterRunEnded(actor.userId, runId)
  return true
}
