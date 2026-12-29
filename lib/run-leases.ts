import 'server-only'
import { admitDirectTurn } from './factory/direct-turn-store'
import type { ThreadMachineStartMode } from './cloud-computer/thread-machines'
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import type { RunCheckpoint } from '@mikka/protocol/device'
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import { hasNativeThreadGoal } from '@mikka/protocol/run'
import { runtimeEnv } from '@/lib/env/server'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { retryWorkerDefinition } from '@/lib/agent-kit/worker'
import { db, pool } from '@/lib/db'
import { agentRuns, devices } from '@/lib/db/schema'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent, runRetriedEvent } from '@/lib/coordinator-events'
import { revokeRunTokens } from '@/lib/mcp/worker'
import { stopRecordingsAfter } from '@/lib/captures/run-end'
import { DEVICE_STAYED_OFFLINE, LEASED_RUN_STATUSES, lostRunOutcome, MAX_RUN_ATTEMPTS, retryFields, retryPrompt } from '@/lib/run-retry'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { deviceSessionOpen } from '@/lib/device-presence'
import { resolveRunOrigin } from '@/lib/run-origin'
import { taskProviderUnavailableMessage } from './cloud-computer/task-provider-admission'
import { ExecutionIdentityError, rebindExecutionDevice, revalidateExecutionIdentity } from './execution-identity'
import { machineOwnedRetryPredicate, standaloneRunBinding, standaloneRunBound } from './tenant-data/thread-bindings'
import { runListChanged } from './live/lists'
import { runChanged } from './live/panels'
import { assertRunProjectResources, isProjectExecutionRefusal } from './project-resources/run-lease'
import { serverRunFailure } from './run-failure-details'
import {
  announceEnd,
  cloudTarget,
  endResourceRefusedRecovery,
  endRun,
  failQueuedSubscriptionRuntime,
  failRunForDaemonUpgrade,
  moveToCloud,
  noMachineCard,
  recordTerminalEvent,
  recoverAdmittedRun,
  takeoverTarget,
  withRetryProjectResources,
  type LeaseRun,
} from './run-leases-recovery'
import type { CloudRecoverySource } from './run-repository-retry'

export { failQueuedSubscriptionRuntime, failRunForDaemonUpgrade }

// Run leases on the server (ADR 0012, decision 2026-11-17-2215). A claim's
// lease lasts as long as the device session that claimed it: `connected`
// extends live leases, `disconnected` ends them (lib/device-session.ts). The
// run-recovery sweep runs `reclaimLostRuns` for each owner, so recovery does
// not depend on an open app/device (and no app or device poll does it again).

/** A bounded cron pass over persisted work, without relying on owner polling. */
export async function sweepExpiredRunLeases(now = new Date()): Promise<{ owners: number; failed: number }> {
  const owners = await db.selectDistinct({ userId: agentRuns.userId }).from(agentRuns)
    .leftJoin(devices, eq(devices.id, agentRuns.deviceId))
    .where(and(
      isNull(agentRuns.deletedAt),
      or(
        and(inArray(agentRuns.status, [...LEASED_RUN_STATUSES]), lt(agentRuns.leaseExpiresAt, now)),
        and(eq(agentRuns.status, 'queued'), isNotNull(agentRuns.retryOf), sql`NOT ${deviceSessionOpen} AND NOT ${machineOwnedRetryPredicate}`),
      ),
    ))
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

/**
 * Ends the owner's runs whose lease ran out, and hands each one to another
 * online machine with the same repository (or queues it again on its own
 * device when none fits) unless its retries are used up. Retries that waited too long
 * for an offline device end too. Soft-deleted threads stay tombstones: recovery
 * must not mint a live retry or terminalize them, so restore can bring them back.
 * Safe to call concurrently: each run ends once.
 */
export async function reclaimLostRuns(userId: string, now = new Date()): Promise<void> {
  const lost = await db.select().from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), inArray(agentRuns.status, [...LEASED_RUN_STATUSES]), lt(agentRuns.leaseExpiresAt, now), isNull(agentRuns.deletedAt)))
    .limit(20)
  for (const run of lost) await reclaimLostRun(run, now)

  // Retries still waiting for a device that is offline go to another
  // machine as soon as one can take them; after a while, to the person.
  const stranded = await db.select({ run: agentRuns }).from(agentRuns)
    .innerJoin(devices, eq(devices.id, agentRuns.deviceId))
    .where(and(
      eq(agentRuns.userId, userId), eq(agentRuns.status, 'queued'), isNotNull(agentRuns.retryOf),
      isNull(agentRuns.deletedAt), sql`NOT ${deviceSessionOpen} AND NOT ${machineOwnedRetryPredicate}`,
    ))
    .limit(20)
  for (const { run } of stranded) {
    if (run.stopRequestedAt) {
      const ended = await endRun(run.id, ['queued'], { status: 'stopped', error: null }, now)
      if (ended) await announceEnd({ ...run, status: 'stopped' })
      continue
    }
    if (hasNativeThreadGoal(run.agentDefinition)) {
      const ended = await endRun(run.id, ['queued'], { status: 'failed', error: DEVICE_STAYED_OFFLINE }, now)
      if (ended) await announceEnd({ ...run, status: 'failed' })
      continue
    }
    try {
      await withRetryProjectResources(run, async () => {
        // Nothing waits on an offline device (设备离线时 is gone): another device takes it, else the person gets the card.
        const target = run.issueId ? await takeoverTarget(run) : null
        if (target && run.agentDefinition?.repositoryAdmission) {
          await recoverAdmittedRun(run, target, now, true)
          return
        }
        if (target) {
          await assertRunProjectResources(pool, { ...run, deviceId: target.deviceId, deviceRepoId: target.deviceRepoId, agentId: target.agentId })
          const moved = await db.update(agentRuns).set({ deviceId: target.deviceId, deviceRepoId: target.deviceRepoId, agentDefinition: await rebindExecutionDevice(pool, run, target.deviceId), updatedAt: now })
            .where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt))).returning({ id: agentRuns.id })
          if (moved.length) { await runListChanged(db, run.id); await runChanged(db, run.id) }
          notifyDeviceWork(target.deviceId)
          return
        }
        const ended = await endRun(run.id, ['queued'], { status: 'failed', error: DEVICE_STAYED_OFFLINE }, now, false, await noMachineCard())
        if (ended) await announceEnd({ ...run, status: 'failed' })
      })
    } catch (error) {
      if (!isProjectExecutionRefusal(error)) throw error
      await endResourceRefusedRecovery(run, now, true, error.code)
    }
  }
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

/**
 * A run whose machine is gone continues elsewhere (decision
 * 2026-10-31-2200-run-machine-fallback, orchestration.md § 4): a cloud thread
 * on an authorized local device after confirmed parking when it has a
 * repository receipt, otherwise on a new sandbox; any other run on the person's own E2B cloud, else another
 * of their devices with 允许自动调度 on, else it ends with the card of what
 * the person can do. The move is the `run_retried` event's `movedTo`.
 */
async function reclaimLostRun(run: LeaseRun, now: Date) {
  const standalone = Boolean(!run.issueId && run.workspaceId && run.threadId &&
    await standaloneRunBound(pool, run.userId, run.workspaceId, run.id) === run.threadId)
  const outcome = lostRunOutcome(run, standalone)
  if (outcome.kind !== 'retry') {
    const status = outcome.kind === 'stopped' ? 'stopped' : 'failed'
    const ended = await endRun(run.id, LEASED_RUN_STATUSES, { status, error: outcome.kind === 'failed' ? outcome.error : null }, now, true)
    if (ended) await announceEnd({ ...run, status })
    return
  }
  try {
    await withRetryProjectResources(run, () => reclaimAuthorizedLostRun(run, outcome, now))
  } catch (error) {
    if (standalone && error instanceof ExecutionIdentityError) {
      await endResourceRefusedRecovery(run, now, false, 'executionAccountUnavailable')
      return
    }
    if (!isProjectExecutionRefusal(error)) throw error
    await endResourceRefusedRecovery(run, now, false, error.code)
  }
}


async function reclaimAuthorizedLostRun(run: LeaseRun, outcome: Extract<ReturnType<typeof lostRunOutcome>, { kind: 'retry' }>, now: Date) {
  const bound = (await db.execute(sql`select b."workspaceId",m."sandboxId",m."operationId",m."deviceId",m."repoId" from computer_run_bindings b
    left join thread_machines m on m."runId"=b."runId" and m."ownerId"=b."ownerId" and m."workspaceId"=b."workspaceId"
    where b."runId"=${run.id} and b."ownerId"=${run.userId}`)).rows[0] as CloudRecoverySource | undefined
  const cloud = bound ? null : await cloudTarget(run)
  const target = cloud || !run.issueId ? null : await takeoverTarget(run)
  // Task-free worktrees and native sessions cannot follow a repository to
  // another device. Recover only on the original authorized placement.
  let retained = false
  if (!run.issueId && run.deviceId) {
    const [device] = await db.select({ kind: devices.kind, online: deviceSessionOpen }).from(devices).where(and(
      eq(devices.id, run.deviceId), eq(devices.ownerId, run.userId), eq(devices.enabled, true), isNull(devices.removedAt)))
    if (bound && device?.kind === 'cloud' && bound.workspaceId === run.workspaceId) {
      const { canReuseStandaloneMachine } = await import('./cloud-computer/thread-machines')
      retained = await canReuseStandaloneMachine(pool, { userId: run.userId, workspaceId: bound.workspaceId }, run.id, 'lease_lost')
    } else if (!bound) {
      retained = Boolean(device?.kind === 'local' && device.online && run.agentDefinition?.pinnedDeviceId === run.deviceId)
    }
  }
  if (run.issueId ? !bound && !cloud && !target : !retained) {
    const ended = await endRun(run.id, LEASED_RUN_STATUSES, { status: 'failed', error: DEVICE_STAYED_OFFLINE }, now, true, await noMachineCard())
    if (ended) await announceEnd({ ...run, status: 'failed' })
    return
  }
  if (target && run.agentDefinition?.repositoryAdmission) {
    await recoverAdmittedRun(run, target, now, false, bound)
    return
  }
  if (target) await assertRunProjectResources(pool, { ...run, deviceId: target.deviceId, deviceRepoId: target.deviceRepoId, agentId: target.agentId })
  const retryId = crypto.randomUUID()
  const where = retained ? 'retrying on the same machine' : bound || cloud ? 'moved to the cloud' : 'handed to another device'
  const recovery = await (await import('@/lib/factory/handoff')).factoryRecoveryHandoff(pool, run, retryPrompt(run, outcome.attempt))
  if (recovery.blocked) {
    const ended = await endRun(run.id, LEASED_RUN_STATUSES, { status: 'failed', error: recovery.blocked }, now, true)
    if (ended) await announceEnd({ ...run, status: 'failed' })
    return
  }
  const retried = await db.transaction(async tx => {
    const [ended] = await tx.update(agentRuns)
      .set({ status: 'failed', stopReason: 'device_lost', failureDetails: serverRunFailure(run.id, now), error: `The machine went offline; ${where} as attempt ${outcome.attempt} of ${MAX_RUN_ATTEMPTS}.`, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, run.id), inArray(agentRuns.status, [...LEASED_RUN_STATUSES]), lt(agentRuns.leaseExpiresAt, now), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt)))
      .returning({ id: agentRuns.id })
    if (!ended) return false
    if (retained) await revalidateExecutionIdentity(pool, run)
    await runListChanged(tx, run.id)
    await runChanged(tx, run.id)
    if (cloud) return true
    // The conversation is named once this commits (decision 2026-11-13-1405); a run that continues one takes its title.
    scheduleThreadTitle(tx, retryId, run.userId, 'created')
    await tx.insert(agentRuns).values({
      id: retryId, userId: run.userId, issueId: run.issueId, agentId: run.agentId, botId: run.botId, source: run.source,
      // A device retry continues the same entry; a legacy source keeps the
      // host's automatic recovery as its origin rather than guessing 'web'.
      ...resolveRunOrigin({ sourceRun: run, defaultOrigin: 'automation' }),
      agentDefinition: retryWorkerDefinition(target ? await rebindExecutionDevice(pool, run, target.deviceId) : run.agentDefinition, recovery.prompt),
      deviceId: target?.deviceId ?? run.deviceId, deviceRepoId: target?.deviceRepoId ?? run.deviceRepoId, status: 'queued', kind: run.kind, baseBranch: run.baseBranch,
      prompt: recovery.prompt, promptTaskStart: recovery.promptTaskStart, promptTaskLength: recovery.promptTaskLength, ...retryFields(run, outcome.attempt),
      workspaceId: run.workspaceId, threadId: run.threadId,
    })
    if (!run.issueId && run.botId && run.workspaceId && run.agentDefinition?.factoryExecution?.entrypoint === 'thread')
      await admitDirectTurn(tx, retryId, run.userId, run.workspaceId)
    await runListChanged(tx, retryId)
    await runChanged(tx, retryId)
    if (bound) {
      // Same thread, new sandbox: the retry gets its own thread machine, built from the workspace snapshot.
      await tx.execute(sql`insert into computer_run_bindings ("runId","botId","workspaceId","ownerId") select ${retryId},"botId","workspaceId","ownerId" from computer_run_bindings where "runId"=${run.id} and "ownerId"=${run.userId}`)
      const sponsored = run.agentDefinition?.taskCompute?.provider === 'cloudflare' || run.agentDefinition?.taskMachine?.provider === 'cloudflare'
      await tx.execute(sql`insert into thread_machines ("runId","workspaceId","ownerId","botId","snapshotId","operationId",state,"issueId") select ${retryId},"workspaceId","ownerId","botId",${sponsored ? 'cloudflare-task-v1' : 'pending'},${crypto.randomUUID()},'starting',${sponsored ? run.issueId : null} from computer_run_bindings where "runId"=${run.id} and "ownerId"=${run.userId} on conflict do nothing`)
    }
    await recordCoordinatorEvent(tx, runRetriedEvent(run, { runId: retryId, attempt: outcome.attempt, maxAttempts: MAX_RUN_ATTEMPTS,
      movedToDeviceId: target?.deviceId ?? null, movedTo: bound ? { kind: 'cloud' } : target ? { kind: 'device', deviceId: target.deviceId } : null }))
    return true
  })
  if (retried) {
    await revokeRunTokens(run.id)
    stopRecordingsAfter([run.id])
    await afterRunEnded(run.userId, run.id)
    if (bound) await startThreadMachine({ userId: run.userId, workspaceId: bound.workspaceId }, retryId)
    if (cloud) await moveToCloud(run, cloud, outcome.attempt, now, startThreadMachine, recovery.briefing)
    else notifyDeviceWork(target?.deviceId ?? run.deviceId)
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
  outcome?: true | { epoch: number; reconcileId: string; sandboxId: string | null; operationId: string }): Promise<boolean> {
  const discardFork = outcome === true
  const missing = outcome === true ? undefined : outcome
  const { FactoryHandoffClosed, RetainedTaskMachineUnavailable, TaskComputeUnavailable, TaskMachineOccupied, threadMachineAction, threadMachineStartFailure } = await import('@/lib/cloud-computer/thread-machines')
  const { ComputerError, TaskWorkspaceArchiveUnavailable } = await import('@/lib/computer/store')
  if (error instanceof FactoryHandoffClosed || error instanceof RetainedTaskMachineUnavailable ||
    (error instanceof ComputerError && error.status === 409 && error.message === 'Thread provisioning in progress' &&
      !(discardFork && error instanceof TaskMachineOccupied))) return false
  const provisionFailure = threadMachineStartFailure(error)
  if (provisionFailure && (provisionFailure.userId !== actor.userId || provisionFailure.workspaceId !== actor.workspaceId || provisionFailure.runId !== runId)) return false
  const { PaidResourceError } = await import('./abuse/policy')
  const noMachine = await noMachineCard()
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
      // A synchronous Fork refused before any worker claimed it never becomes a usable Thread.
      // Preserve the terminal evidence for cleanup and Factory reconciliation.
      ...(discardFork && run.threadRelation === 'fork' ? { deletedAt: now, deletedBy: actor.userId } : {}),
      stopReason: 'device_lost', failureDetails: serverRunFailure(runId, now),
      error: run.error ?? (error instanceof PaidResourceError ? error.code
        : error instanceof TaskWorkspaceArchiveUnavailable ? TaskWorkspaceArchiveUnavailable.code
        : error instanceof TaskComputeUnavailable && run.agentDefinition?.taskCompute?.provider === error.provider
          ? taskProviderUnavailableMessage(error.provider) : DEVICE_STAYED_OFFLINE), finishedAt: now, updatedAt: now })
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
  // boundary-fallback: best-effort thread-machine teardown after terminal failure has already committed
  if (missing?.sandboxId !== null) await threadMachineAction(pool, actor, runId, 'end', missing).catch(() => undefined)
  // Admission may have failed before any machine row existed, so do not rely
  // on cleanup to reconcile the committed failure. This hook is idempotent.
  await afterRunEnded(actor.userId, runId)
  return true
}
