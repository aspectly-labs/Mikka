import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { Sandbox } from 'e2b'
import { z } from 'zod'
import { wakeThreadDelivery } from '../run-completion-effects'
import { jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import { isCloudEdition } from '@/lib/edition'
import { e2bCreateAccount } from '@/lib/secrets/e2b-resource'
import { agentRuns } from '../db/schema'
import { connectForCommitEffects } from '../db/commit-effects'
import { lockApprovedHandoff, type PausedPlanner } from '../factory/approved-spec-handoff'
import { taskActivityChanged } from '../factory/activity-live'
import { cloudStartupSpan, cloudStartupPhases, cloudStartupRunAttributes } from '@/lib/computer/startup-tracing'
import { withRunSpan } from '@/lib/tracing/context'
import { E2BKeyError } from '@/lib/secrets/flag'
import { admittedTaskCompute, allocatedTaskProvider, previousTaskComputeSource } from './task-compute-provider'
import { e2bCanReplaceOperation } from './e2b-compute-billing'
import { revalidateExecutionIdentity } from '../execution-identity'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { installComputerRuntime } from '@/lib/computer/e2b-provider'
import { CLOUD_WORKER_COMMAND, CLOUD_PRELOADER_WAKE_COMMAND, CLOUD_PRELOADER_WAKE_RECEIPT } from '@/lib/computer/worker-command'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { computerTemplate, sizedTaskTemplate, withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { switchOfficialWorkerRelease, runtimeRequestOptions } from '@/lib/computer/official-runtime'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { workerCommand, logRuntimeRefreshFailure } from './thread-worker-logs'
import { fencedPublication, quoteShell, REGISTRATION_WAITING } from '@/lib/computer/registration-command'
import { openWorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import { hostedSnapshot } from './sponsored-task'
import { portableTaskArchiveEnabled } from './task-workspace-archive-store'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { readEnv, runtimeEnv } from '@/lib/env/server'
import type { Actor } from './subagents'
import {
  cancelQuietly, isActiveRunStatus, isTerminalRunStatus, isTimestampLive, validateHttpsWorkerOrigin,
  type ThreadMachineActionResult, type ThreadMachineRecord,
} from './machine-types'
import {
  applyTxBudget, assertTaskMachineAvailable, budgetUntil, buildBootstrapPublishCommand, e2bSandboxOptions,
  isUnclaimedNeverStartedRun, isUnclaimedQueuedRun, lockPolicy, lockTaskMachine,
  FactoryHandoffClosed, recordFailedThreadStart, RetainedTaskMachineUnavailable, sandboxGone,
  TaskComputeUnavailable, THREAD_MACHINE_SQL, threadDesktop, threadMachineProvider, threadMachineStartFailure,
} from './thread-machines'
import { replaceGoneSandbox } from './thread-machine-snapshots'
import { adoptTaskMachine, adoptStandaloneMachine } from './thread-machine-handoff'
import { type StandaloneStartMode, canAcknowledgeQueuedThreadStop, admitStandaloneStart, acknowledgeQueuedThreadStop } from './thread-machine-actions'
import {
  releaseStoppedRegistration, abortStoppedQueuedRun, lockUnclaimedQuestionRuntimeRecovery,
  publishAndRegisterThreadWorker, runWorkerRefreshMaintenance, startThreadDesktop,
  type EnsureThreadMachineProvider, type ProvisionContext,
} from './thread-machine-bootstrap'
import { acquireAndRecordSandbox } from './thread-machine-sandbox'

async function validateExactQuestionMachine(st: ProvisionContext, run: any, machine: ThreadMachineRecord | undefined): Promise<ThreadMachineActionResult | null> {
  st.refreshPhase = st.timings.next('question_machine')
  const continuation = run.questionContinuation
  if (!continuation?.requireSessionResume || typeof continuation.requiredSandboxId !== 'string' ||
    !machine?.sandboxId || machine.sandboxId !== continuation.requiredSandboxId ||
    machine.ownerId !== st.actor.userId || machine.workspaceId !== st.actor.workspaceId ||
    machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId || machine.issueId !== run.issueId ||
    machine.botId !== run.runtimeBotId) throw new ComputerError(409, 'Original question machine unavailable')
  if (st.refreshRuntime && (run.status !== 'failed' || (run.sessionId !== continuation.originSessionId &&
    !(run.sessionId === null && st.unclaimedQuestionRecovery)))) throw new ComputerError(409, 'Original question machine unavailable')
  st.refreshPhase = st.timings.next('question_source')
  const source = await st.client.query(THREAD_MACHINE_SQL.questionSource, [
    continuation.questionId, st.actor.userId, st.runId, continuation.originRunId, continuation.originSessionId,
    run.agentId, run.deviceId, run.deviceRepoId, st.actor.workspaceId, run.runtimeBotId, run.issueId, machine.snapshotId, st.refreshRuntime,
  ])
  if (!source.rowCount) throw new ComputerError(409, 'Original question machine unavailable')
  st.refreshPhase = st.timings.next('question_machine')
  // A live worker may have claimed between answer commit and this wake.
  // Its lease, credentials and native process must remain untouched.
  if (['preparing', 'running', 'waiting_input'].includes(run.status) && isTimestampLive(run.leaseExpiresAt)) {
    await st.client.query('COMMIT')
    return { runId: st.runId, state: 'running' }
  }
  if (isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Thread provisioning in progress')
  return null
}

async function checkExistingRunningMachine(
  st: ProvisionContext,
  machine: ThreadMachineRecord,
  freshTemplate: () => string,
): Promise<{ early?: ThreadMachineActionResult; machine: ThreadMachineRecord }> {
  st.refreshPhase = st.timings.next('provider_state')
  const base = await e2bSandboxOptions(st.actor.userId, machine.sandboxId!)
  const state = await withE2BErrors(st.actor.userId, false, () => Sandbox.getInfo(machine.sandboxId!, { ...base, ...runtimeRequestOptions(st.refreshBudget), ...(st.refreshBudget ? { retries: 0 } : {}) })).catch((error: unknown) => {
    if (sandboxGone(error)) return null
    throw error
  })
  st.refreshPhase = st.timings.next('admission')
  if (!state) return { machine: await replaceGoneSandbox(st.client, st.runId, freshTemplate()) }
  if (state.state !== 'paused' && !st.refreshRuntime) {
    const current = await st.provider.connect(machine.sandboxId!, st.actor.workspaceId)
    if ((await current.files.read('/opt/mikka/worker-source-sha', { user: 'root' })).trim() !== readEnv('MIKKA_CLOUD_WORKER_SHA'))
      throw new ComputerError(409, 'Worker version mismatch; refresh the idle task runtime')
    await switchOfficialWorkerRelease(current, { sourceCommit: readEnv('MIKKA_CLOUD_WORKER_SOURCE_COMMIT') ?? '', workerSha: readEnv('MIKKA_CLOUD_WORKER_SHA') ?? '', previousSha: readEnv('MIKKA_CLOUD_WORKER_SHA') ?? '' }, { deviceId: machine.deviceId ?? '', workspaceId: st.actor.workspaceId, operationId: st.leaseId }, 'verify')
    await st.client.query('COMMIT')
    return { early: { runId: st.runId, state: 'running' }, machine }
  }
  // The provider paused this sandbox on its own timeout. E2B stops billing
  // at pause, so persist the end of the running interval before resuming.
  await st.client.query(`UPDATE thread_machines SET "computeSeconds"="computeSeconds"+GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,"runningSince"=NULL,state='paused' WHERE "runId"=$1 AND "runningSince" IS NOT NULL`, [st.runId])
  taskActivityChanged(st.client, st.runId)
  machine.state = 'paused'
  return { machine }
}

export type ThreadMachineStartMode = StandaloneStartMode | PausedPlanner

async function reserveProvisionLease(st: ProvisionContext, run: any, startMode?: ThreadMachineStartMode, deadline?: number) {
  const { client, actor, runId, leaseId } = st
  if (!st.refreshRuntime) {
    st.refreshPhase = st.timings.next('execution_identity')
    await revalidateExecutionIdentity(client, run)
    st.refreshPhase = st.timings.next('admission')
  }
  st.exactQuestionMachine = run.questionContinuation?.requireSessionResume === true
  const repositoryTask = Boolean(run.remoteUrl)
  const compute = admittedTaskCompute(run.agentDefinition)
  if (!compute || compute.provider !== 'e2b') throw new ComputerError(409, 'Task machine provider changed')
  const machineSize = compute.sku?.provider === 'e2b' ? compute.sku.size : run.agentDefinition?.projectExecution?.environment?.e2bMachineSize ?? undefined
  const requireVerifiedHardware = run.agentDefinition?.taskCompute?.requireVerifiedHardware === true
  const checkPlacement = compute.sku && !st.exactQuestionMachine && !st.refreshRuntime && !run.retryOf && !run.questionContinuation && repositoryTask
  const priorSource = checkPlacement && run.issueId
    ? await previousTaskComputeSource(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, runId, repositoryKey: run.repoPath }) : null
  const requiresPortableSource = Boolean(priorSource && (allocatedTaskProvider(priorSource) !== 'e2b' ||
    (priorSource.size !== null && priorSource.size !== machineSize) || (requireVerifiedHardware && !priorSource.hardwareVerified)))
  if (requiresPortableSource && (priorSource!.capture !== 'ready' || !portableTaskArchiveEnabled()))
    throw new TaskWorkspaceArchiveUnavailable()
  const freshTemplate = () => repositoryTask ? sizedTaskTemplate(run.runHarness, machineSize, runtimeEnv(), requireVerifiedHardware) : computerTemplate()
  let machine = (await client.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [runId])).rows[0]
  const standalone = run.issueId === null && run.thread_id != null
  const standaloneSource = standalone && (run.retryOf ?? run.continuesRunId)
  let planner: PausedPlanner | undefined
  let reconnectAllocation = false
  if (typeof startMode === 'object' && !('epoch' in startMode)) planner = startMode
  else if (startMode) reconnectAllocation = await admitStandaloneStart(client, actor, run, standalone, machine, startMode)
  st.standalone = standalone
  st.reconnectAllocation = reconnectAllocation || Boolean(planner)
  if (standalone && (!machine || machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId ||
    machine.botId !== run.runtimeBotId || machine.issueId !== null || run.botId !== null ||
    (machine.deviceId && (machine.deviceId !== run.deviceId || machine.repoId !== run.deviceRepoId)) ||
    (!repositoryTask && run.repoPath !== `thread:${run.thread_id}`))) throw new ComputerError(409, 'Thread placement unavailable')
  if (machine?.snapshotId === hostedSnapshot || run.agentDefinition?.taskMachine) throw new ComputerError(409, 'Task machine provider changed')
  if (run.status === 'queued' && run.stopRequestedAt) {
    if (st.exactQuestionMachine) throw new ComputerError(409, 'Thread stopped')
    if (!await canAcknowledgeQueuedThreadStop(client, actor, run, machine)) throw new ComputerError(409, 'Task runtime is busy')
    await abortStoppedQueuedRun(st, machine?.operationId)
  }
  if (machine?.sandboxId && (machine.lifecycle?.requiresNativeExit === true || run.stopRequestedAt ||
    (run.stopReason === 'device_lost' && (run.startedAt != null || run.sessionId != null || run.deviceTokenId != null))) && run.report?.safePoint?.session !== 'exited')
    throw new ComputerError(409, 'Task runtime is busy')
  if (!st.refreshRuntime && !st.exactQuestionMachine && (run.issueId || standalone) && machine?.sandboxId && machine.deviceId &&
    machine.ownerId === actor.userId && machine.workspaceId === actor.workspaceId && machine.issueId === run.issueId &&
    (machine.state === 'paused' || machine.state === 'error' || (machine.state === 'running' && run.status === 'queued'))) st.retainedSandboxId = machine.sandboxId
  if (st.exactQuestionMachine && run.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
  if (st.retainedSandboxId && !st.refreshRuntime && (run.status !== 'queued' || run.stopRequestedAt)) throw new ComputerError(409, 'Retained task runtime is not queued')
  if (repositoryTask && !repositoryBindingMatches(run.repoPath, run.remoteUrl)) throw new ComputerError(409, 'Repository identity unavailable')
  if (st.exactQuestionMachine) {
    const early = await validateExactQuestionMachine(st, run, machine)
    if (early) return { early }
  }
  st.refreshPhase = st.timings.next('admission')
  if (st.refreshRuntime) {
    if (!machine?.sandboxId || !machine.deviceId || !threadMachineTemplateKind(machine)) throw new ComputerError(409, 'Existing official task runtime required')
    if (machine.ownerId !== actor.userId || machine.workspaceId !== actor.workspaceId || machine.deviceId !== run.deviceId) throw new ComputerError(404, 'Thread unavailable')
    const idle = await client.query(THREAD_MACHINE_SQL.refreshIdleDevice, [machine.deviceId, actor.userId])
    if (!idle.rowCount) throw new ComputerError(409, 'Task runtime is busy')
    if (isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Thread provisioning in progress')
  }
  if (machine?.state === 'ended') throw new ComputerError(409, 'Thread ended')
  if (!reconnectAllocation && !st.exactQuestionMachine && !st.retainedSandboxId && machine?.state === 'running' && machine.sandboxId) {
    const checked = await checkExistingRunningMachine(st, machine, freshTemplate)
    if (checked.early) return { early: checked.early }
    machine = checked.machine
  }
  if (isTimestampLive(machine?.workerLeaseUntil) && machine?.state !== 'paused') throw new ComputerError(409, 'Thread provisioning in progress')
  if ((standaloneSource && !machine.sandboxId) || !machine || machine.snapshotId === 'pending' || (!machine.sandboxId && (!cloudTemplateOrigin(machine.snapshotId)
    || await e2bCanReplaceOperation(client, actor.userId, machine.operationId)))) {
    const kind = !repositoryTask ? 'desktop' : run.runHarness === 'claude_code' ? 'claude' : run.runHarness === 'codex' ? 'codex' : null
    const newThread = (run.threadRelation === 'fork' || run.threadRelation === 'side') && !run.retryOf && !run.continuesRunId
    let adopted
    if (standaloneSource) {
      if (!kind || newThread) throw new RetainedTaskMachineUnavailable()
      adopted = await adoptStandaloneMachine(client, actor, runId, run.runtimeBotId, standaloneSource)
    } else if (!newThread && !requiresPortableSource && run.issueId && kind) {
      adopted = await adoptTaskMachine(client, actor, runId, run, kind, checkPlacement && !run.continuesRunId ? machineSize : undefined)
    }
    if (adopted) { machine = adopted; st.retainedSandboxId = adopted.sandboxId }
    else {
      if (planner) throw new FactoryHandoffClosed()
      if (run.issueId) await assertTaskMachineAvailable(client, actor, run.issueId, runId)
      const template = freshTemplate()
      st.selectEnvironmentSnapshot = repositoryTask
      machine = (await client.query<ThreadMachineRecord>(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","snapshotId","operationId",state,"templateKind")
        VALUES ($1,$2,$3,$4,$5,$6,$7,'starting',$8) ON CONFLICT ("runId") DO UPDATE SET
        "snapshotId"=EXCLUDED."snapshotId","templateKind"=EXCLUDED."templateKind","issueId"=EXCLUDED."issueId",
        "operationId"=EXCLUDED."operationId","environmentSnapshotId"=NULL RETURNING *`,
      [runId, actor.workspaceId, actor.userId, run.runtimeBotId, run.issueId ?? null, template, randomUUID(), cloudTemplateOrigin(template)?.kind ?? null])).rows[0]
    }
  }
  // The normal adoption query picks the VM. Roll back a competing transfer atomically.
  if (planner && machine.sandboxId !== planner.sandboxId) throw new FactoryHandoffClosed()
  if (st.retainedSandboxId && !st.refreshRuntime) {
    if (!isUnclaimedQueuedRun(run) || isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Retained task runtime is busy')
    const idle = await client.query(THREAD_MACHINE_SQL.retainedIdleDevice, [machine.deviceId, actor.userId, runId])
    if (!idle.rowCount) throw new ComputerError(409, 'Retained task runtime is busy')
    st.refreshDeadline = Date.now() + 240_000
    st.refreshBudget = budgetUntil(st.refreshDeadline)
  }
  // Cloud recovery must know which provider account owns this exact operation
  // even if the process exits immediately after the provisioning lease commits.
  if (isCloudEdition() && !machine.sandboxId) await e2bCreateAccount(actor.userId, machine.operationId, undefined, client)
  // Persist the official template and operation ID before provider requests.
  const reservation = await client.query<{ epoch: number }>(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '15 minutes',epoch=epoch+1,"lifecycleAt"=now(),
    lifecycle=(lifecycle-'pausedAt'-'providerMissingAt'-'providerMissingReceipt'-'reconcileId'-'reconcileUntil'-'creationMissingAt')||jsonb_build_object('phase',CASE WHEN "sandboxId" IS NULL THEN 'create_requested' ELSE 'resume_requested' END,'owner','run-recovery','failures',0,'startFailures',CASE WHEN lifecycle->>'phase'='start_failed' THEN COALESCE(${jsonbSafeIntSql('lifecycle','startFailures')},0) ELSE 0 END)
      ||CASE WHEN "sandboxId" IS NULL AND $4::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END,
    state=CASE WHEN $3::boolean AND state='running' THEN 'error' ELSE state END
    WHERE "runId"=$1 AND ($5::timestamptz IS NULL OR clock_timestamp()<$5) RETURNING epoch`,
  [runId, leaseId, Boolean(st.retainedSandboxId), isCloudEdition(), deadline ? new Date(deadline) : null])
  if (!reservation.rowCount) throw new FactoryHandoffClosed()
  armDueTimerAfterCommit(client, 'run-recovery')
  await client.query('COMMIT')
  st.reservedStartLease = true
  st.machine = machine
  return { early: undefined, epoch: reservation.rows[0].epoch, machine, repositoryTask, priorSource, requiresPortableSource, freshTemplate }
}

async function deferFailedStart(st: ProvisionContext, failedSandboxId: string | null) {
  const { pool, actor, runId, leaseId } = st
  let observedClosed = false
  try {
    if (st.machine?.issueId) {
      const [{ issueForUser }, { drizzle }] = await Promise.all([import('../issue-access'), import('drizzle-orm/node-postgres')])
      const issue = await issueForUser(actor.userId, st.machine.issueId, true, drizzle(pool), { withoutBody: true })
      observedClosed = !issue || ['done', 'canceled', 'duplicate'].includes(issue.status) || Boolean(issue.content?.attrs?.mikka?.deletedAt)
    }
  } finally {
    // Release this exact lease even if reading the task failed.
    const startFailures = `LEAST(COALESCE(${jsonbSafeIntSql('m.lifecycle','startFailures')},0)+1,16)`
    const retryDelay = `LEAST(300000,5000*POWER(2,LEAST((${startFailures})-1,6)))`
    await pool.query(`UPDATE thread_machines m SET state=CASE WHEN observer.status='queued'
      AND (observer."leaseExpiresAt" IS NULL OR observer."leaseExpiresAt"<=now()) THEN 'error' ELSE m.state END,
      "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,
      lifecycle=(m.lifecycle-'reconcileId'-'reconcileUntil')||jsonb_build_object('phase','start_failed','owner','run-recovery','startFailures',${startFailures},
        'observedStatus',observer.status,'observedStop',(observer."stopRequestedAt" IS NOT NULL),'observedClosed',(m."issueId" IS NOT NULL AND $6::boolean)),
      "lifecycleAt"=now()+(${retryDelay})::double precision*interval '1 millisecond'
      FROM agent_runs observer
      WHERE observer.id=m."runId" AND m."runId"=$1 AND m."ownerId"=$2 AND m."workspaceId"=$3 AND m."sandboxId"=$4 AND m."workerLeaseId"=$5 AND m.state<>'ended'`,
      [runId,actor.userId,actor.workspaceId,failedSandboxId,leaseId,observedClosed])
  }
}

async function handleProvisionFailure(st: ProvisionContext, error: unknown, startMode?: ThreadMachineStartMode): Promise<never> {
  const { pool, client, actor, runId, leaseId } = st
  logRuntimeRefreshFailure(runId, st.parallelFailurePhase ?? st.refreshPhase, error, undefined, st.refreshRuntime || st.upgradeRetainedRuntime ? 'refresh' : 'start')
  const teardown: Promise<unknown>[] = []
  if (st.preparingEnvironment) {
    teardown.push(
      import('../project-resources/cloudflare-environment-snapshot')
        .then(m => m.failE2BEnvironmentPreparation(client, actor, runId, leaseId))
        .catch(cleanupError => logRuntimeRefreshFailure(runId, 'rollback', cleanupError)),
    )
  }
  if (st.workerBroker) {
    teardown.push(st.workerBroker.close().catch(cleanupError => logRuntimeRefreshFailure(runId, 'rollback', cleanupError)))
  }
  if (teardown.length) await Promise.all(teardown)
  if (isProjectExecutionRefusal(error) && !st.reservedStartLease) throw error
  if (st.runtimeRollback) {
    try { await st.runtimeRollback() } catch (rollbackError) { logRuntimeRefreshFailure(runId, 'rollback', rollbackError) }
  }
  const leaseCleanup = st.refreshRuntime
    ? pool.query(
      `UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "ownerId"=$2 AND "workerLeaseId"=$3 AND state<>'ended'`,
      [runId, actor.userId, leaseId],
    )
    : st.exactQuestionMachine
      ? pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId])
      : null
  if (leaseCleanup) {
    await leaseCleanup.catch(cleanupError => logRuntimeRefreshFailure(runId, 'rollback', cleanupError))
  } else if (st.retainedSandboxId || (typeof startMode === 'object' && st.reservedStartLease)) {
    const failedSandboxId = st.retainedSandboxId ?? (typeof startMode === 'object' ? startMode.sandboxId : null)
    await deferFailedStart(st, failedSandboxId).catch(cleanupError => logRuntimeRefreshFailure(runId, 'rollback', cleanupError))
    throw Object.assign(new RetainedTaskMachineUnavailable(), { cause: error })
  }
  if (!leaseCleanup && st.reservedStartLease && error && typeof error === 'object') {
    recordFailedThreadStart(error, Object.freeze({ userId: actor.userId, workspaceId: actor.workspaceId, runId, leaseId }))
  }
  throw error
}

async function ensureThreadMachineInternal(
  pool: Pool, actor: Actor, initial: typeof agentRuns.$inferSelect, provider: EnsureThreadMachineProvider, desktop: typeof threadDesktop, refreshRuntime: boolean, startMode?: ThreadMachineStartMode,
): Promise<ThreadMachineActionResult & { registeredStandalone?: boolean }> {
  const runId = initial.id
  const refreshDeadline = refreshRuntime ? Date.now() + 240_000 : undefined
  const client = await connectForCommitEffects(pool)
  const timings = cloudStartupPhases(cloudStartupRunAttributes(runId))
  const st: ProvisionContext = {
    pool, client, actor, runId, leaseId: randomUUID(), provider, desktop, refreshRuntime, timings,
    refreshDeadline, refreshBudget: refreshDeadline ? budgetUntil(refreshDeadline) : undefined,
    refreshPhase: timings.next('admission'), exactQuestionMachine: false, upgradeRetainedRuntime: false,
    unclaimedQuestionRecovery: null, unclaimedRuntimeSwitchStarted: false, selectEnvironmentSnapshot: false,
    reservedStartLease: false, preparingEnvironment: false, portableTransfer: { archive: null },
  }
  try {
    await client.query('BEGIN')
    await applyTxBudget(client, st.refreshBudget)
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    if (initial.issueId) await lockTaskMachine(client, actor, initial.issueId)
    const approval = initial.issueId && initial.kind === 'implement' && initial.status === 'queued'
      ? await lockApprovedHandoff(client, actor, runId) : undefined
    if (approval?.closed) throw new FactoryHandoffClosed()
    if (approval?.retryAt) throw new FactoryHandoffClosed(approval.retryAt)
    if (refreshRuntime) {
      await lockPolicy(client, actor.workspaceId)
      st.unclaimedQuestionRecovery = await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId)
    }
    const run = (await client.query(THREAD_MACHINE_SQL.provisionRun(refreshRuntime), [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!run || run.deletedAt || !(refreshRuntime ? isTerminalRunStatus(run.status) : isActiveRunStatus(run.status))) throw new ComputerError(404, 'Thread unavailable')
    await assertRunProjectResources(client, { ...run, baseBranch: run.runBaseBranch })
    return await withRunSpan('cloud.thread.provision', { ...cloudStartupRunAttributes(runId), 'mikka.run_id': runId }, async () => {
      const reserved = await reserveProvisionLease(st, run, startMode, approval?.deadline)
      if (reserved.early) return reserved.early
      const acquired = await acquireAndRecordSandbox(st, run, reserved.machine, reserved.repositoryTask, reserved.priorSource, reserved.requiresPortableSource, reserved.freshTemplate)
      if (acquired.early) return acquired.early
      const { sandbox, machine, freshOfficialMachine } = acquired
      st.refreshPhase = timings.next('runtime_configuration')
      const origin = validateHttpsWorkerOrigin(readEnv('MIKKA_CLOUD_WORKER_URL'))
      if (!origin) throw new Error('Worker unavailable')
      const expectedSha = readEnv('MIKKA_CLOUD_WORKER_SHA')
      const handoff = `/run/mikka-viewer/thread-${st.leaseId}.json`, directory = '/home/user/.mikka/worker'
      const command = buildBootstrapPublishCommand(handoff)
      const publish = st.standalone ? fencedPublication(command, reserved.epoch) : command
      let phaseOutput = ''
      Object.assign(st, {
        run, machine, sandbox, expectedSha, officialKind: threadMachineTemplateKind(machine),
        origin, handoff, directory, publish, registrationWaiting: false,
        onRegistrationOutput: (chunk: string) => {
          phaseOutput = (phaseOutput + chunk).slice(-1024)
          if (!st.registrationWaiting && phaseOutput.includes(REGISTRATION_WAITING)) {
            st.registrationWaiting = true
            st.refreshPhase = timings.next('worker_register')
          }
        },
      })
      st.refreshPhase = timings.next('read_worker')
      const [sourceSha] = await Promise.all([
        (reserved.repositoryTask && freshOfficialMachine && !refreshRuntime && !st.retainedSandboxId && !st.exactQuestionMachine &&
          expectedSha && /^[a-f0-9]{40}$/.test(expectedSha) && typeof sandbox.commands.streamInput === 'function'
          ? openWorkerBootstrapBroker(sandbox, {
            runId, leaseId: st.leaseId, workerSha: expectedSha, handoff, directory,
            prepare: `install -d -o user -g user -m 700 /home/user/.mikka ${directory}`, publish,
            wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`, wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
            start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`, timeoutMs: 40_000, registrationTimeoutMs: 30_000,
          }, { ...runtimeRequestOptions(st.refreshBudget), onStdout: st.onRegistrationOutput }).then(broker => { st.workerBroker = broker; return broker.sourceSha })
          : sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root', ...runtimeRequestOptions(st.refreshBudget) }).then(value => value.trim())
        ).catch(error => { st.parallelFailurePhase ??= 'read_worker'; throw error }),
        reserved.repositoryTask || st.standalone ? undefined : installComputerRuntime(sandbox, st.refreshBudget).catch(error => { st.parallelFailurePhase ??= 'install_computer'; throw error }),
      ])
      st.refreshPhase = timings.next('verify_worker')
      st.sourceSha = sourceSha
      const upgradeQuestion = st.exactQuestionMachine && isUnclaimedNeverStartedRun(run)
      st.upgradeRetainedRuntime = Boolean(!refreshRuntime && (st.retainedSandboxId || upgradeQuestion) && expectedSha && sourceSha !== expectedSha && st.officialKind)
      if (refreshRuntime || st.upgradeRetainedRuntime) await runWorkerRefreshMaintenance(st, upgradeQuestion)
      else if (!expectedSha || sourceSha !== expectedSha) throw new Error('Worker version mismatch')
      st.refreshPhase = timings.next('start_desktop')
      if (!reserved.repositoryTask && !st.standalone) await startThreadDesktop(pool, actor, runId, st.leaseId, sandbox, desktop, st.refreshBudget)
      return await publishAndRegisterThreadWorker(st)
    }, run.agentDefinition?.traceContext)
  } catch (error) {
    await client.query('ROLLBACK')
    // Admission refusal or a retained-machine stop leaves cleanup with its existing owner.
    if (st.retainedStopAcknowledged || error instanceof FactoryHandoffClosed) throw error
    return await handleProvisionFailure(st, error, startMode)
  } finally {
    await cancelQuietly(st.portableTransfer.archive?.stream)
    timings.end()
    client.release()
  }
}

/** The queued run is moved to a dedicated device before any worker can claim
 * it. Bot workers are denied these runs by claimCloudRun. */
export async function ensureThreadMachine(
  pool: Pool,
  actor: Actor,
  runId: string,
  provider: EnsureThreadMachineProvider = threadMachineProvider,
  desktop = threadDesktop,
  refreshRuntime = false,
  startMode?: ThreadMachineStartMode,
): Promise<ThreadMachineActionResult> {
  z.uuid().parse(runId)
  const { rows: [run] } = await pool.query<typeof agentRuns.$inferSelect>(THREAD_MACHINE_SQL.ensureLookupRun, [runId, actor.userId, actor.workspaceId])
  if (!run || run.deletedAt) throw new ComputerError(404, 'Thread unavailable')
  // Admission precedes even retained-machine connect/refresh. A refusal must
  // not acquire provisioning custody, rewrite its timer, or disturb an old VM.
  return withRunProjectResources(pool, run, async () => {
    let resourceRefused = false
    const compute = admittedTaskCompute(run.agentDefinition)
    try {
      return await cloudStartupSpan('cloud.thread.ensure', cloudStartupRunAttributes(runId), async () => {
        if (!compute) throw new ComputerError(409, 'Task machine placement is unavailable')
        if (compute.provider === 'cloudflare') {
          if (refreshRuntime) throw new ComputerError(409, 'Cloudflare task images are release-bound')
          return (await import('./sponsored-lifecycle')).ensureSponsoredTaskMachine(pool, actor, runId)
        }
        const result = await ensureThreadMachineInternal(pool, actor, run, provider, desktop, refreshRuntime, startMode)
        // Do this after the bootstrap client is released. A queued reply may
        // immediately provision a successor on this very machine.
        if ('registeredStandalone' in result && result.registeredStandalone) await wakeThreadDelivery(actor.userId, runId)
        return { runId: result.runId, state: result.state }
      })
    } catch (error) {
      resourceRefused = error instanceof FactoryHandoffClosed || isProjectExecutionRefusal(error)
      const failedStart = threadMachineStartFailure(error)
      if (failedStart && !run.issueId && await releaseStoppedRegistration(pool, actor, runId, failedStart.leaseId, false))
        await acknowledgeQueuedThreadStop(pool, actor, runId, provider)
      if (compute?.sku && !resourceRefused) {
        const { CloudflareTaskProviderError } = await import('../eve/cloudflare-task-bridge')
        const unavailable = compute.provider === 'cloudflare'
          ? error instanceof CloudflareTaskProviderError && (error.status === 429 || error.status >= 500)
          : error instanceof E2BKeyError && ['e2b_unavailable', 'e2b_template_unavailable', 'e2b_limit_reached'].includes(error.code)
        if (unavailable) {
          const retryable = new TaskComputeUnavailable(compute.provider, error)
          const failed = threadMachineStartFailure(error)
          if (failed) recordFailedThreadStart(retryable, failed)
          throw retryable
        }
      }
      throw error
    } finally {
      if (!resourceRefused) {
        // boundary-fallback: advisory lifecycleAt nudge in finally must not mask primary outcome; previous durable deadline remains
        await pool.query(`UPDATE thread_machines SET "lifecycleAt"=CASE WHEN "lifecycleAt">now() THEN "lifecycleAt" ELSE now() END
          WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
            AND (state<>'ended' OR "sandboxId" IS NOT NULL OR "workerLeaseUntil" IS NOT NULL)`, [runId, actor.userId, actor.workspaceId])
          .catch(() => {})
        armDueTimerSoon('run-recovery')
      }
    }
  })
}
