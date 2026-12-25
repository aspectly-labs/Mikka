import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { Sandbox } from 'e2b'
import { z } from 'zod'
import type { agentRuns } from '../db/schema'
import { connectForCommitEffects } from '../db/commit-effects'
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
import { quoteShell, REGISTRATION_WAITING } from '@/lib/computer/registration-command'
import { openWorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import { hostedSnapshot } from './sponsored-task'
import { portableTaskArchiveEnabled } from './e2b-task-workspace-archive'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectResources } from '../project-resources/run-lease'
import { readEnv, runtimeEnv } from '@/lib/env/server'
import type { Actor } from './subagents'
import {
  isActiveRunStatus, isTerminalRunStatus, isTimestampLive, validateHttpsWorkerOrigin,
  type ThreadMachineActionResult, type ThreadMachineRecord,
} from './machine-types'
import {
  applyTxBudget, assertTaskMachineAvailableImpl, budgetUntil, e2bSandboxOptions,
  isUnclaimedNeverStartedRun, isUnclaimedQueuedRun, lockTaskMachine, recordFailedThreadStart,
  RetainedTaskMachineUnavailable, sandboxGone, TaskComputeUnavailable, type threadDesktop,
  threadMachineStartFailure, type ThreadMachineSql,
} from './thread-machine-shared'
import { replaceGoneSandbox } from './thread-machine-snapshots'
import { adoptTaskMachine, canAcknowledgeQueuedThreadStop } from './thread-machine-actions'
import {
  lockUnclaimedQuestionRuntimeRecoveryImpl, publishAndRegisterThreadWorker,
  runWorkerRefreshMaintenance, startThreadDesktop, type BootstrapContext,
} from './thread-machine-bootstrap'
import {
  abortStoppedQueuedRun, acquireAndRecordSandbox, lockPolicyAndQuestions,
  type EnsureThreadMachineProvider, type ProvisionState,
} from './thread-machine-sandbox'

export type { EnsureThreadMachineProvider } from './thread-machine-sandbox'

async function validateExactQuestionMachine(st: ProvisionState, run: any, machine: ThreadMachineRecord | undefined): Promise<ThreadMachineActionResult | null> {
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
  const source = await st.client.query(st.queries.questionSource, [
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

async function checkExistingRunningMachine(st: ProvisionState, machine: ThreadMachineRecord, freshTemplate: () => string): Promise<{ early?: ThreadMachineActionResult; machine: ThreadMachineRecord }> {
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

async function reserveProvisionLease(st: ProvisionState, run: any) {
  const { client, actor, runId, leaseId, queries } = st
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
    if (!await canAcknowledgeQueuedThreadStop(client, actor, run, machine, queries)) throw new ComputerError(409, 'Task runtime is busy')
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
    const idle = await client.query(queries.refreshIdleDevice, [machine.deviceId, actor.userId])
    if (!idle.rowCount) throw new ComputerError(409, 'Task runtime is busy')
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
    const adopted = !newThread && !requiresPortableSource && run.issueId && kind ? await adoptTaskMachine(client, actor, runId, run, kind, queries) : null
    if (adopted) { machine = adopted; st.retainedSandboxId = adopted.sandboxId }
    else {
      if (run.issueId) await assertTaskMachineAvailableImpl(client, actor, run.issueId, queries.unconfirmedNativeExitSql, runId)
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
    const idle = await client.query(queries.retainedIdleDevice, [machine.deviceId, actor.userId, runId])
    if (!idle.rowCount) throw new ComputerError(409, 'Retained task runtime is busy')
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

async function handleProvisionFailure(st: ProvisionState, error: unknown): Promise<never> {
  const { pool, client, actor, runId, leaseId, queries } = st
  logRuntimeRefreshFailure(runId, st.parallelFailurePhase ?? st.refreshPhase, error, undefined, st.refreshRuntime || st.upgradeRetainedRuntime ? 'refresh' : 'start')
  await client.query('ROLLBACK')
  if (st.preparingEnvironment) {
    const { failE2BEnvironmentPreparation } = await import('../project-resources/cloudflare-environment-snapshot')
    // boundary-fallback: preserve primary provisioning error if marking E2B environment preparation failed errors
    await failE2BEnvironmentPreparation(client, actor, runId, leaseId).catch(() => undefined)
  }
  // boundary-fallback: preserve primary provisioning error if remote E2B broker cleanup fails
  await st.workerBroker?.close().catch(() => undefined)
  if (isProjectExecutionRefusal(error) && !st.reservedStartLease) throw error
  if (st.runtimeRollback) {
    try { await st.runtimeRollback() } catch (rollbackError) { logRuntimeRefreshFailure(runId, 'rollback', rollbackError) }
  }
  if (st.refreshRuntime) {
    // boundary-fallback: preserve primary refresh error if lease cleanup query fails; workerLeaseUntil TTL bounds recovery
    await pool.query(`UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "ownerId"=$2 AND "workerLeaseId"=$3 AND state<>'ended'`, [runId, actor.userId, leaseId]).catch(() => undefined)
  } else if (st.exactQuestionMachine) {
    // boundary-fallback: preserve primary question-resume error if lease cleanup query fails; workerLeaseUntil TTL bounds recovery
    await pool.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId]).catch(() => undefined)
  } else if (st.retainedSandboxId) {
    // boundary-fallback: preserve RetainedTaskMachineUnavailable error if lease cleanup query fails; workerLeaseUntil TTL bounds recovery
    await pool.query(queries.retainedFailureCleanup, [runId, actor.userId, actor.workspaceId, st.retainedSandboxId, leaseId]).catch(() => undefined)
    throw Object.assign(new RetainedTaskMachineUnavailable(), { cause: error })
  } else if (st.reservedStartLease && error && typeof error === 'object') {
    recordFailedThreadStart(error, Object.freeze({ userId: actor.userId, workspaceId: actor.workspaceId, runId, leaseId }))
  }
  throw error
}

async function ensureThreadMachineInternal(
  pool: Pool, actor: Actor, runId: string, provider: EnsureThreadMachineProvider, desktop: typeof threadDesktop,
  refreshRuntime: boolean, queries: ThreadMachineSql, buildPublish: (handoff: string) => string,
  recordSandbox: (sandboxId: string, leaseId: string, stagePortableWorkspace?: boolean) => Promise<boolean>,
  recordCancelled: (sandboxId: string, operationId: string) => Promise<boolean>,
): Promise<ThreadMachineActionResult> {
  const refreshDeadline = refreshRuntime ? Date.now() + 240_000 : undefined
  const client = await connectForCommitEffects(pool)
  const timings = cloudStartupPhases(cloudStartupRunAttributes(runId))
  const st: ProvisionState = {
    pool, client, actor, runId, leaseId: randomUUID(), provider, desktop, refreshRuntime, queries, buildPublish, timings,
    refreshDeadline, refreshBudget: refreshDeadline ? budgetUntil(refreshDeadline) : undefined,
    refreshPhase: timings.next('admission'), exactQuestionMachine: false, upgradeRetainedRuntime: false,
    unclaimedQuestionRecovery: null, unclaimedRuntimeSwitchStarted: false, selectEnvironmentSnapshot: false,
    reservedStartLease: false, preparingEnvironment: false, portableTransfer: { archive: null },
    recordSandbox, recordCancelled,
  }
  try {
    await client.query('BEGIN')
    await applyTxBudget(client, st.refreshBudget)
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${runId}`])
    const taskOwner = (await client.query(queries.taskOwnerIssue, [runId, actor.userId])).rows[0]
    if (taskOwner?.issueId) await lockTaskMachine(client, actor, taskOwner.issueId)
    if (refreshRuntime) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      st.unclaimedQuestionRecovery = await lockUnclaimedQuestionRuntimeRecoveryImpl(client, actor, runId, queries)
    }
    const run = (await client.query(queries.provisionRun(refreshRuntime), [runId, actor.userId, actor.workspaceId])).rows[0]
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
      const handoff = `/run/mikka-viewer/thread-${st.leaseId}.json`, directory = '/home/user/.mikka/worker', publish = buildPublish(handoff)
      let phaseOutput = ''
      const ctx: BootstrapContext = {
        pool, client, actor, runId, leaseId: st.leaseId, run, machine, sandbox, queries,
        refreshRuntime, exactQuestionMachine: st.exactQuestionMachine, retainedSandboxId: st.retainedSandboxId,
        upgradeRetainedRuntime: false, anonymousFreshMachine, expectedSha, sourceSha: '', officialKind: threadMachineTemplateKind(machine),
        origin, handoff, directory, publish, refreshDeadline: st.refreshDeadline, refreshBudget: st.refreshBudget,
        questionRuntimeUpgrade: st.questionRuntimeUpgrade, unclaimedQuestionRecovery: st.unclaimedQuestionRecovery,
        unclaimedRuntimeSwitchStarted: st.unclaimedRuntimeSwitchStarted, registrationWaiting: false,
        onRegistrationOutput: (chunk: string) => {
          phaseOutput = (phaseOutput + chunk).slice(-1024)
          if (!ctx.registrationWaiting && phaseOutput.includes(REGISTRATION_WAITING)) {
            ctx.registrationWaiting = true
            st.refreshPhase = timings.next('worker_register')
          }
        },
        setPhase: phase => { st.refreshPhase = timings.next(phase) },
        lockPolicyAndQuestions: opts => lockPolicyAndQuestions(st, opts),
      }
      st.refreshPhase = timings.next('read_worker')
      const [sourceSha] = await Promise.all([
        (reserved.repositoryTask && anonymousFreshMachine && !refreshRuntime && !st.retainedSandboxId && !st.exactQuestionMachine &&
          expectedSha && /^[a-f0-9]{40}$/.test(expectedSha) && typeof sandbox.commands.streamInput === 'function'
          ? openWorkerBootstrapBroker(sandbox, {
            runId, leaseId: st.leaseId, workerSha: expectedSha, handoff, directory,
            prepare: `install -d -o user -g user -m 700 /home/user/.mikka ${directory}`, publish,
            wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`, wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
            start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`, timeoutMs: 40_000, registrationTimeoutMs: 30_000,
          }, { ...runtimeRequestOptions(st.refreshBudget), onStdout: ctx.onRegistrationOutput }).then(broker => { st.workerBroker = broker; ctx.workerBroker = broker; return broker.sourceSha })
          : sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root', ...runtimeRequestOptions(st.refreshBudget) }).then(value => value.trim())
        ).catch(error => { st.parallelFailurePhase ??= 'read_worker'; throw error }),
        reserved.repositoryTask ? undefined : installComputerRuntime(sandbox, st.refreshBudget).catch(error => { st.parallelFailurePhase ??= 'install_computer'; throw error }),
      ])
      st.refreshPhase = timings.next('verify_worker')
      ctx.sourceSha = sourceSha
      const upgradeQuestion = st.exactQuestionMachine && isUnclaimedNeverStartedRun(run)
      st.upgradeRetainedRuntime = Boolean(!refreshRuntime && (st.retainedSandboxId || upgradeQuestion) && expectedSha && sourceSha !== expectedSha && ctx.officialKind)
      ctx.upgradeRetainedRuntime = st.upgradeRetainedRuntime
      if (refreshRuntime || st.upgradeRetainedRuntime) {
        try { await runWorkerRefreshMaintenance(ctx, upgradeQuestion) }
        finally {
          st.refreshDeadline = ctx.refreshDeadline; st.refreshBudget = ctx.refreshBudget
          st.questionRuntimeUpgrade = ctx.questionRuntimeUpgrade; st.unclaimedRuntimeSwitchStarted = ctx.unclaimedRuntimeSwitchStarted
          st.runtimeRollback = ctx.runtimeRollback; st.verifyRefreshedRuntime = ctx.verifyRefreshedRuntime
        }
      } else if (!expectedSha || sourceSha !== expectedSha) throw new Error('Worker version mismatch')
      st.refreshPhase = timings.next('start_desktop')
      if (!reserved.repositoryTask) await startThreadDesktop(pool, actor, runId, st.leaseId, sandbox, desktop, st.refreshBudget)
      return await publishAndRegisterThreadWorker(ctx)
    }, run.agentDefinition?.traceContext)
  } catch (error) {
    return await handleProvisionFailure(st, error)
  } finally {
    // boundary-fallback: R2 archive stream may already be consumed or closed during provisioning teardown
    await st.portableTransfer.archive?.stream.cancel().catch(() => undefined)
    timings.end()
    client.release()
  }
}

/** The queued run is moved to a dedicated device before any worker can claim
 * it. Bot workers are denied these runs by claimCloudRun. */
export async function ensureThreadMachineImpl(
  pool: Pool, actor: Actor, runId: string, provider: EnsureThreadMachineProvider, desktop: typeof threadDesktop,
  refreshRuntime: boolean, queries: ThreadMachineSql, buildPublish: (handoff: string) => string,
  recordSandbox: (sandboxId: string, leaseId: string, stagePortableWorkspace?: boolean) => Promise<boolean>,
  recordCancelled: (sandboxId: string, operationId: string) => Promise<boolean>,
): Promise<ThreadMachineActionResult> {
  z.uuid().parse(runId)
  const { rows: [run] } = await pool.query<typeof agentRuns.$inferSelect>(queries.ensureLookupRun, [runId, actor.userId, actor.workspaceId])
  if (!run) throw new ComputerError(404, 'Thread unavailable')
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
        return ensureThreadMachineInternal(pool, actor, runId, provider, desktop, refreshRuntime, queries, buildPublish, recordSandbox, recordCancelled)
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
