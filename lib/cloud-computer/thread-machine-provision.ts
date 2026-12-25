import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { Sandbox } from 'e2b'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { agentRuns } from '../db/schema'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { cloudStartupSpan, cloudStartupPhases, cloudStartupRunAttributes } from '@/lib/computer/startup-tracing'
import { withRunSpan } from '@/lib/tracing/context'
import { E2BKeyError } from '@/lib/secrets/flag'
import { admittedTaskCompute, allocatedTaskProvider, previousTaskComputeSource, taskWorkspaceArchiveSource } from './task-compute-provider'
import { e2bCanReplaceOperation, settleE2BAwakeInterval } from './e2b-compute-billing'
import { revalidateExecutionIdentity } from '../execution-identity'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { botWorkspacePath, initializeBotWorkspace } from '@/lib/computer/bot-workspace'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '@/lib/computer/store'
import { installComputerRuntime } from '@/lib/computer/e2b-provider'
import { CLOUD_WORKER_COMMAND, CLOUD_PRELOADER_WAKE_COMMAND, CLOUD_PRELOADER_WAKE_RECEIPT } from '@/lib/computer/worker-command'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { computerTemplate, sizedTaskTemplate, withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { switchOfficialWorkerRelease, runtimeRequestOptions } from '@/lib/computer/official-runtime'
import { armDueTimerAfterCommit, armDueTimerSoon } from '@/lib/due-timer'
import { threadSnapshotsEnabled } from './thread-lifecycle-provider'
import { workerCommand, logRuntimeRefreshFailure } from './thread-worker-logs'
import { quoteShell, REGISTRATION_WAITING } from '@/lib/computer/registration-command'
import { openWorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import { hostedSnapshot } from './sponsored-task'
import { portableTaskArchiveEnabled, stageE2BTaskWorkspace } from './e2b-task-workspace-archive'
import { loadTaskWorkspaceArchive } from './task-workspace-archive-store'
import { recordCancelledThreadSessionEnd } from './thread-machine-sessions'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { readEnv, runtimeEnv } from '@/lib/env/server'
import type { Actor } from './subagents'
import {
  cancelQuietly, isActiveRunStatus, isTerminalRunStatus, isTimestampLive, validateHttpsWorkerOrigin,
  type ThreadMachineActionResult, type ThreadMachineRecord,
} from './machine-types'
import {
  applyTxBudget, assertTaskMachineAvailable, budgetUntil, buildBootstrapPublishCommand, e2bSandboxOptions,
  isUnclaimedNeverStartedRun, isUnclaimedQueuedRun, lockPolicy, lockTaskMachine, recordCancelledSandbox,
  recordFailedThreadStart, recordThreadSandbox, RetainedTaskMachineUnavailable, sandboxGone,
  TaskComputeUnavailable, THREAD_MACHINE_SQL, threadDesktop, threadMachineProvider, threadMachineStartFailure,
} from './thread-machines'
import { createFromEnvironmentOrTemplate, replaceGoneSandbox, restoreThreadMachineFromSnapshot } from './thread-machine-snapshots'
import { adoptTaskMachine, canAcknowledgeQueuedThreadStop } from './thread-machine-actions'
import {
  abortStoppedQueuedRun, lockPolicyAndQuestions, lockUnclaimedQuestionRuntimeRecovery,
  publishAndRegisterThreadWorker, runWorkerRefreshMaintenance, startThreadDesktop,
  type EnsureThreadMachineProvider, type ProvisionContext,
} from './thread-machine-bootstrap'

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
  if (['preparing', 'running', 'waiting_input'].includes(run.status) && isTimestampLive(run.leaseExpiresAt)) {
    await st.client.query('COMMIT')
    return { runId: st.runId, state: 'running' }
  }
  if (isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Thread provisioning in progress')
  return null
}

async function checkExistingRunningMachine(st: ProvisionContext, machine: ThreadMachineRecord, freshTemplate: () => string): Promise<{ early?: ThreadMachineActionResult; machine: ThreadMachineRecord }> {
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
  await st.client.query(`UPDATE thread_machines SET "computeSeconds"="computeSeconds"+GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,"runningSince"=NULL,state='paused' WHERE "runId"=$1 AND "runningSince" IS NOT NULL`, [st.runId])
  taskActivityChanged(st.client, st.runId)
  machine.state = 'paused'
  return { machine }
}

async function reserveProvisionLease(st: ProvisionContext, run: any) {
  const { client, actor, runId, leaseId } = st
  if (!st.refreshRuntime) {
    st.refreshPhase = st.timings.next('execution_identity')
    await revalidateExecutionIdentity(client, run)
    st.refreshPhase = st.timings.next('admission')
  }
  st.exactQuestionMachine = run.questionContinuation?.requireSessionResume === true
  const repositoryTask = Boolean(run.remoteUrl), compute = admittedTaskCompute(run.agentDefinition)
  if (!compute || compute.provider !== 'e2b') throw new ComputerError(409, 'Task machine provider changed')
  const machineSize = compute.sku?.provider === 'e2b' ? compute.sku.size : run.agentDefinition?.projectExecution?.environment?.e2bMachineSize ?? undefined
  const requireVerifiedHardware = run.agentDefinition?.taskCompute?.requireVerifiedHardware === true
  const priorSource = compute.sku && !st.exactQuestionMachine && !st.refreshRuntime && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
    ? await previousTaskComputeSource(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, runId, repositoryKey: run.repoPath }) : null
  const requiresPortableSource = Boolean(priorSource && (allocatedTaskProvider(priorSource) !== 'e2b' ||
    (priorSource.size !== null && priorSource.size !== machineSize) || (requireVerifiedHardware && !priorSource.hardwareVerified)))
  if (requiresPortableSource && (priorSource!.capture !== 'ready' || !portableTaskArchiveEnabled()))
    throw new TaskWorkspaceArchiveUnavailable()
  const freshTemplate = () => repositoryTask ? sizedTaskTemplate(run.runHarness, machineSize, runtimeEnv(), requireVerifiedHardware) : computerTemplate()
  let machine = (await client.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [runId])).rows[0]
  if (machine?.snapshotId === hostedSnapshot || run.agentDefinition?.taskMachine) throw new ComputerError(409, 'Task machine provider changed')
  if (run.status === 'queued' && run.stopRequestedAt) {
    if (st.exactQuestionMachine) throw new ComputerError(409, 'Thread stopped')
    if (!await canAcknowledgeQueuedThreadStop(client, actor, run, machine)) throw new ComputerError(409, 'Task runtime is busy')
    await abortStoppedQueuedRun(st, machine?.operationId)
  }
  if (machine?.sandboxId && (machine.lifecycle?.requiresNativeExit === true || run.stopRequestedAt ||
    (run.stopReason === 'device_lost' && (run.startedAt != null || run.sessionId != null || run.deviceTokenId != null))) && run.report?.safePoint?.session !== 'exited')
    throw new ComputerError(409, 'Task runtime is busy')
  if (!st.refreshRuntime && !st.exactQuestionMachine && run.issueId && machine?.sandboxId && machine.deviceId &&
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
    if (!(await client.query(THREAD_MACHINE_SQL.refreshIdleDevice, [machine.deviceId, actor.userId])).rowCount) throw new ComputerError(409, 'Task runtime is busy')
    if (isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Thread provisioning in progress')
  }
  if (machine?.state === 'ended') throw new ComputerError(409, 'Thread ended')
  if (!st.exactQuestionMachine && !st.retainedSandboxId && machine?.state === 'running' && machine.sandboxId) {
    const checked = await checkExistingRunningMachine(st, machine, freshTemplate)
    if (checked.early) return { early: checked.early }
    machine = checked.machine
  }
  if (isTimestampLive(machine?.workerLeaseUntil) && machine?.state !== 'paused') throw new ComputerError(409, 'Thread provisioning in progress')
  if (!machine || machine.snapshotId === 'pending' || (!machine.sandboxId && (!cloudTemplateOrigin(machine.snapshotId)
    || await e2bCanReplaceOperation(client, actor.userId, machine.operationId)))) {
    const kind = !repositoryTask ? 'desktop' : run.runHarness === 'claude_code' ? 'claude' : run.runHarness === 'codex' ? 'codex' : null
    const newThread = run.threadRelation === 'fork' || run.threadRelation === 'side'
    const adopted = !newThread && !requiresPortableSource && run.issueId && kind ? await adoptTaskMachine(client, actor, runId, run, kind) : null
    if (adopted) { machine = adopted; st.retainedSandboxId = adopted.sandboxId }
    else {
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
  if (st.retainedSandboxId && !st.refreshRuntime) {
    if (!isUnclaimedQueuedRun(run) || isTimestampLive(machine.workerLeaseUntil)) throw new ComputerError(409, 'Retained task runtime is busy')
    if (!(await client.query(THREAD_MACHINE_SQL.retainedIdleDevice, [machine.deviceId, actor.userId, runId])).rowCount) throw new ComputerError(409, 'Retained task runtime is busy')
    st.refreshDeadline = Date.now() + 240_000
    st.refreshBudget = budgetUntil(st.refreshDeadline)
  }
  await client.query(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '15 minutes',epoch=epoch+1,"lifecycleAt"=now(),
    lifecycle=(lifecycle-'pausedAt')||jsonb_build_object('phase',CASE WHEN "sandboxId" IS NULL THEN 'create_requested' ELSE 'resume_requested' END,'owner','run-recovery','failures',0),
    state=CASE WHEN $3::boolean AND state='running' THEN 'error' ELSE state END WHERE "runId"=$1`, [runId, leaseId, Boolean(st.retainedSandboxId)])
  armDueTimerAfterCommit(client, 'run-recovery')
  await client.query('COMMIT')
  st.reservedStartLease = true
  return { early: undefined, machine, repositoryTask, priorSource, requiresPortableSource, freshTemplate }
}

async function acquireAndRecordSandbox(
  st: ProvisionContext, run: any, machine: ThreadMachineRecord, repositoryTask: boolean,
  priorSource: Awaited<ReturnType<typeof previousTaskComputeSource>>, requiresPortableSource: boolean, freshTemplate: () => string,
) {
  const { pool, client, actor, runId, leaseId, provider } = st
  if (st.exactQuestionMachine) {
    st.refreshPhase = st.timings.next('provider_state')
    const state = provider.state ? await provider.state(machine.sandboxId!, actor.userId, st.refreshBudget)
      : (await withE2BErrors(actor.userId, false, async () => Sandbox.getInfo(machine.sandboxId!, { ...await e2bSandboxOptions(actor.userId, machine.sandboxId!), ...runtimeRequestOptions(st.refreshBudget), ...(st.refreshBudget ? { retries: 0 } : {}) }))).state
    if (state !== 'running' && state !== 'paused') throw new ComputerError(409, 'Original question machine unavailable')
    if (state === 'running' && machine.state === 'running' && !st.refreshRuntime) {
      await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId])
      return { early: { runId, state: 'running' } as ThreadMachineActionResult }
    }
  }
  st.refreshPhase = st.timings.next('connect')
  const connected = machine.sandboxId ? await provider.connect(machine.sandboxId, actor.workspaceId, st.refreshBudget).catch((error: unknown) => {
    if (sandboxGone(error)) return null
    throw error
  }) : null
  if (st.exactQuestionMachine && (!connected || connected.sandboxId !== machine.sandboxId)) throw new ComputerError(409, 'Original question machine unavailable')
  if (st.refreshRuntime && !connected) throw new ComputerError(409, 'Original task machine unavailable')
  if (connected && !st.refreshRuntime && !st.exactQuestionMachine && machine.snapshotState === 'ready')
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND "snapshotState"='ready' AND state<>'ended'`, [runId, machine.sandboxId])
  const pendingPortableRestore = machine.lifecycle?.portableWorkspaceRestorePending === true
  if ((!connected || pendingPortableRestore) && !st.refreshRuntime && !st.exactQuestionMachine && !run.retryOf && !run.questionContinuation && repositoryTask && run.issueId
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
    if (last) st.portableTransfer.archive = await loadTaskWorkspaceArchive(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, repositoryKey: run.repoPath }, last.runId, AbortSignal.timeout(120_000))
    const source = st.portableTransfer.archive?.source
    if (last?.state === 'ready' && (source ? source.epoch !== Number(last.epoch) || source.operationId !== last.operationId : run.threadRelation !== 'fork'))
      throw new ComputerError(409, 'Latest task workspace archive is unavailable')
  }
  const portableWorkspace = st.portableTransfer.archive
  if (requiresPortableSource && !connected && (portableWorkspace ? portableWorkspace.source.runId !== priorSource!.runId : run.threadRelation !== 'fork'))
    throw new TaskWorkspaceArchiveUnavailable()
  if (pendingPortableRestore && !portableWorkspace) throw new ComputerError(409, 'Pending task workspace restore is unavailable')
  const restoreCandidate = !portableWorkspace && machine.snapshotId !== hostedSnapshot && !st.refreshRuntime && !st.exactQuestionMachine && threadSnapshotsEnabled() &&
    machine.snapshotState === 'ready' && Boolean(machine.filesystemSnapshotId) && (machine.sandboxId ? !connected : ['restore', 'error'].includes(machine.state))
  let restored: Awaited<ReturnType<typeof restoreThreadMachineFromSnapshot>> = null
  if (restoreCandidate) {
    st.refreshDeadline = Date.now() + 240_000; st.refreshBudget = budgetUntil(st.refreshDeadline)
    const restoreTemplate = freshTemplate()
    const restoreKind = cloudTemplateOrigin(restoreTemplate)?.kind ?? (run.remoteUrl ? (run.runHarness === 'claude_code' ? 'claude' : 'codex') : 'desktop')
    restored = await restoreThreadMachineFromSnapshot(pool, actor, runId, leaseId, { sandboxId: machine.sandboxId ?? null, kind: restoreKind }, restoreTemplate, provider)
  }
  if (st.retainedSandboxId && portableWorkspace) st.retainedSandboxId = undefined
  if (st.retainedSandboxId && (!connected || connected.sandboxId !== st.retainedSandboxId) && !restored) throw new ComputerError(409, 'Retained task machine unavailable')
  if (machine.sandboxId && !connected && !restored) {
    machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  if (restored) machine = restored.machine
  const fresh = !connected && !restored && !machine.sandboxId && !machine.deviceId
  let sandbox = restored?.sandbox ?? connected
  if (!sandbox) {
    const created = await createFromEnvironmentOrTemplate(pool, actor, runId, leaseId, provider, st.selectEnvironmentSnapshot, run, machine, freshTemplate, () => { st.preparingEnvironment = true })
    sandbox = created.sandbox; machine = created.machine
  }
  const anonymousFreshMachine = fresh && !machine.environmentSnapshotId && ['claude', 'codex'].includes(cloudTemplateOrigin(machine.snapshotId)?.kind ?? '')
  st.refreshPhase = st.timings.next('record_sandbox')
  if (!await recordThreadSandbox(pool, runId, sandbox.sandboxId, leaseId, Boolean(portableWorkspace))) {
    if (!machine.sandboxId && await recordCancelledSandbox(pool, runId, sandbox.sandboxId, machine.operationId)) {
      await provider.kill(sandbox.sandboxId, actor.userId)
      await settleE2BAwakeInterval(actor.userId, sandbox.sandboxId)
      await recordCancelledThreadSessionEnd(pool, { runId, ownerId: actor.userId, workspaceId: actor.workspaceId, sandboxId: sandbox.sandboxId, operationId: machine.operationId })
    }
    throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  if (restored) {
    machine.sandboxId = sandbox.sandboxId; st.retainedSandboxId = sandbox.sandboxId
    await pool.query(`UPDATE thread_machines SET "snapshotState"='failed' WHERE "runId"=$1 AND "sandboxId"=$2 AND state<>'ended'`, [runId, sandbox.sandboxId])
  }
  st.refreshPhase = st.timings.next('post_connect_admission')
  await client.query('BEGIN')
  await applyTxBudget(client, st.refreshBudget)
  await lockPolicyAndQuestions(st, { recovery: Boolean(st.unclaimedQuestionRecovery) })
  const again = (await client.query(THREAD_MACHINE_SQL.postConnectRun, [runId, actor.userId])).rows[0]
  if (st.exactQuestionMachine && again?.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
  if (st.retainedSandboxId && !st.refreshRuntime && (again?.status !== 'queued' || again.stopRequestedAt)) throw new ComputerError(409, 'Retained task runtime is no longer queued')
  if (again?.status === 'queued' && again.stopRequestedAt) await abortStoppedQueuedRun(st, machine.operationId)
  await client.query('COMMIT')
  if (portableWorkspace) {
    const receipt = await stageE2BTaskWorkspace(sandbox, runId, portableWorkspace, AbortSignal.timeout(120_000))
    const staged = await client.query(`UPDATE thread_machines SET lifecycle=(lifecycle-'portableWorkspaceRestorePending')||jsonb_build_object('portableWorkspaceRestore',$5::jsonb)
      WHERE "runId"=$1 AND "workerLeaseId"=$2 AND "operationId"=$3 AND "sandboxId"=$4 AND state<>'ended'`,
    [runId, leaseId, machine.operationId, sandbox.sandboxId, JSON.stringify(receipt)])
    if (!staged.rowCount) throw new ComputerError(409, 'Portable task workspace provisioning changed')
  }
  if (!machine.sandboxId && !repositoryTask && threadMachineTemplateKind(machine) && run.repoPath === botWorkspacePath(run.runtimeBotId))
    await initializeBotWorkspace(sandbox, run.runtimeBotId)
  return { early: undefined, sandbox, machine, anonymousFreshMachine }
}

async function handleProvisionFailure(st: ProvisionContext, error: unknown): Promise<never> {
  const { pool, client, actor, runId, leaseId } = st
  logRuntimeRefreshFailure(runId, st.parallelFailurePhase ?? st.refreshPhase, error, undefined, st.refreshRuntime || st.upgradeRetainedRuntime ? 'refresh' : 'start')
  await client.query('ROLLBACK')
  const teardown: Promise<unknown>[] = []
  if (st.preparingEnvironment) teardown.push(import('../project-resources/cloudflare-environment-snapshot').then(m => m.failE2BEnvironmentPreparation(client, actor, runId, leaseId)))
  if (st.workerBroker) teardown.push(st.workerBroker.close())
  if (teardown.length) await Promise.allSettled(teardown)
  if (isProjectExecutionRefusal(error) && !st.reservedStartLease) throw error
  if (st.runtimeRollback) {
    try { await st.runtimeRollback() } catch (rollbackError) { logRuntimeRefreshFailure(runId, 'rollback', rollbackError) }
  }
  const leaseCleanup = st.refreshRuntime
    ? pool.query(`UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "ownerId"=$2 AND "workerLeaseId"=$3 AND state<>'ended'`, [runId, actor.userId, leaseId])
    : st.exactQuestionMachine
      ? pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId])
      : st.retainedSandboxId
        ? pool.query(THREAD_MACHINE_SQL.retainedFailureCleanup, [runId, actor.userId, actor.workspaceId, st.retainedSandboxId, leaseId])
        : null
  if (leaseCleanup) await Promise.allSettled([leaseCleanup])
  if (st.retainedSandboxId && !st.refreshRuntime && !st.exactQuestionMachine) throw Object.assign(new RetainedTaskMachineUnavailable(), { cause: error })
  if (!leaseCleanup && st.reservedStartLease && error && typeof error === 'object')
    recordFailedThreadStart(error, Object.freeze({ userId: actor.userId, workspaceId: actor.workspaceId, runId, leaseId }))
  throw error
}

async function ensureThreadMachineInternal(
  pool: Pool, actor: Actor, runId: string, provider: EnsureThreadMachineProvider, desktop: typeof threadDesktop, refreshRuntime: boolean,
): Promise<ThreadMachineActionResult> {
  const refreshDeadline = refreshRuntime ? Date.now() + 240_000 : undefined
  const client = await connectForCommitEffects(pool), timings = cloudStartupPhases(cloudStartupRunAttributes(runId))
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
    const taskOwner = (await client.query(THREAD_MACHINE_SQL.taskOwnerIssue, [runId, actor.userId])).rows[0]
    if (taskOwner?.issueId) await lockTaskMachine(client, actor, taskOwner.issueId)
    if (refreshRuntime) {
      await lockPolicy(client, actor.workspaceId)
      st.unclaimedQuestionRecovery = await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId)
    }
    const run = (await client.query(THREAD_MACHINE_SQL.provisionRun(refreshRuntime), [runId, actor.userId, actor.workspaceId])).rows[0]
    if (!run || !(refreshRuntime ? isTerminalRunStatus(run.status) : isActiveRunStatus(run.status))) throw new ComputerError(404, 'Thread unavailable')
    await assertRunProjectResources(client, { ...run, baseBranch: run.runBaseBranch })
    return await withRunSpan('cloud.thread.provision', { ...cloudStartupRunAttributes(runId), 'mikka.run_id': runId }, async () => {
      const reserved = await reserveProvisionLease(st, run)
      if (reserved.early) return reserved.early
      const acquired = await acquireAndRecordSandbox(st, run, reserved.machine, reserved.repositoryTask, reserved.priorSource, reserved.requiresPortableSource, reserved.freshTemplate)
      if (acquired.early) return acquired.early
      const { sandbox, machine, anonymousFreshMachine } = acquired
      st.refreshPhase = timings.next('runtime_configuration')
      const origin = validateHttpsWorkerOrigin(readEnv('MIKKA_CLOUD_WORKER_URL'))
      if (!origin) throw new Error('Worker unavailable')
      const expectedSha = readEnv('MIKKA_CLOUD_WORKER_SHA')
      const handoff = `/run/mikka-viewer/thread-${st.leaseId}.json`, directory = '/home/user/.mikka/worker', publish = buildBootstrapPublishCommand(handoff)
      let phaseOutput = ''
      Object.assign(st, {
        run, machine, sandbox, anonymousFreshMachine, expectedSha, officialKind: threadMachineTemplateKind(machine),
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
        (reserved.repositoryTask && anonymousFreshMachine && !refreshRuntime && !st.retainedSandboxId && !st.exactQuestionMachine &&
          expectedSha && /^[a-f0-9]{40}$/.test(expectedSha) && typeof sandbox.commands.streamInput === 'function'
          ? openWorkerBootstrapBroker(sandbox, {
            runId, leaseId: st.leaseId, workerSha: expectedSha, handoff, directory,
            prepare: `install -d -o user -g user -m 700 /home/user/.mikka ${directory}`, publish,
            wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`, wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
            start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`, timeoutMs: 40_000, registrationTimeoutMs: 30_000,
          }, { ...runtimeRequestOptions(st.refreshBudget), onStdout: st.onRegistrationOutput }).then(broker => { st.workerBroker = broker; return broker.sourceSha })
          : sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root', ...runtimeRequestOptions(st.refreshBudget) }).then(value => value.trim())
        ).catch(error => { st.parallelFailurePhase ??= 'read_worker'; throw error }),
        reserved.repositoryTask ? undefined : installComputerRuntime(sandbox, st.refreshBudget).catch(error => { st.parallelFailurePhase ??= 'install_computer'; throw error }),
      ])
      st.refreshPhase = timings.next('verify_worker')
      st.sourceSha = sourceSha
      const upgradeQuestion = st.exactQuestionMachine && isUnclaimedNeverStartedRun(run)
      st.upgradeRetainedRuntime = Boolean(!refreshRuntime && (st.retainedSandboxId || upgradeQuestion) && expectedSha && sourceSha !== expectedSha && st.officialKind)
      if (refreshRuntime || st.upgradeRetainedRuntime) await runWorkerRefreshMaintenance(st, upgradeQuestion)
      else if (!expectedSha || sourceSha !== expectedSha) throw new Error('Worker version mismatch')
      st.refreshPhase = timings.next('start_desktop')
      if (!reserved.repositoryTask) await startThreadDesktop(pool, actor, runId, st.leaseId, sandbox, desktop, st.refreshBudget)
      return await publishAndRegisterThreadWorker(st)
    }, run.agentDefinition?.traceContext)
  } catch (error) {
    return await handleProvisionFailure(st, error)
  } finally {
    await cancelQuietly(st.portableTransfer.archive?.stream)
    timings.end()
    client.release()
  }
}

export async function ensureThreadMachine(
  pool: Pool, actor: Actor, runId: string,
  provider: EnsureThreadMachineProvider = threadMachineProvider,
  desktop = threadDesktop,
  refreshRuntime = false,
): Promise<ThreadMachineActionResult> {
  z.uuid().parse(runId)
  const { rows: [run] } = await pool.query<typeof agentRuns.$inferSelect>(THREAD_MACHINE_SQL.ensureLookupRun, [runId, actor.userId, actor.workspaceId])
  if (!run) throw new ComputerError(404, 'Thread unavailable')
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
        return ensureThreadMachineInternal(pool, actor, runId, provider, desktop, refreshRuntime)
      })
    } catch (error) {
      resourceRefused = isProjectExecutionRefusal(error)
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
        await pool.query(`UPDATE thread_machines SET "lifecycleAt"=now()
          WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
            AND (state<>'ended' OR "sandboxId" IS NOT NULL OR "workerLeaseUntil" IS NOT NULL)`, [runId, actor.userId, actor.workspaceId])
          .catch(() => {})
        armDueTimerSoon('run-recovery')
      }
    }
  })
}
