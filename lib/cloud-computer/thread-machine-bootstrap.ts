import 'server-only'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import type { Sandbox } from 'e2b'
import { anonymousStartupHint, firstAnonymousTask } from '../computer/anonymous-startup-hint'
import { runChanged } from '../live/panels'
import { connectForCommitEffects } from '../db/commit-effects'
import { DEVICE_REGISTRATION_CHANNEL, subscribeShared } from '../db/listen'
import { taskActivityChanged } from '../factory/activity-live'
import { captureTraceContext } from '@/lib/tracing/context'
import { daemonTraceSettings } from '@/lib/tracing/config'
import { rebindExecutionDevice, revalidateExecutionIdentity } from '../execution-identity'
import { matchesRepositoryAdmission } from '@/lib/repository-admission'
import { ComputerError } from '@/lib/computer/store'
import { computerPermission } from '@/lib/computer/permission'
import { CLOUD_WORKER_COMMAND, CLOUD_PRELOADER_WAKE_COMMAND, CLOUD_PRELOADER_WAKE_RECEIPT } from '@/lib/computer/worker-command'
import { type CloudTemplateKind } from '@/lib/cloud-template-models'
import { stageOfficialWorkerRelease, switchOfficialWorkerRelease, runtimeCommandOptions, runtimeRequestOptions, type RuntimeBudget } from '@/lib/computer/official-runtime'
import { secretMaskerFor } from '@/lib/secrets/runtime'
import { afterRunEnded } from '@/lib/run-completion-effects'
import { logThreadLifecycle } from './thread-lifecycle-log'
import { readWorkerTail, saveWorkerTail, workerCommand, type RuntimeRefreshPhase } from './thread-worker-logs'
import { registrationCommand, quoteShell, REGISTRATION_COMPLETE, REGISTRATION_LEGACY } from '@/lib/computer/registration-command'
import type { WorkerBootstrapBroker } from '@/lib/computer/bootstrap-broker'
import type { cloudStartupPhases } from '@/lib/computer/startup-tracing'
import { finishThreadRegistration, prepareThreadRegistration } from './thread-registration'
import { settleE2BAwakeInterval } from './e2b-compute-billing'
import { recordCancelledThreadSessionEnd } from './thread-machine-sessions'
import type { loadTaskWorkspaceArchive } from './task-workspace-archive-store'
import { vercelPreviewProtectionBypass } from '../computer/preview-transport'
import { factoryEventId } from '../factory/event-id'
import { questionFingerprint } from '../factory/questions/contract'
import { unclaimedPlanQuestionContinuation } from '../factory/questions/execution-continuation'
import type { FactoryTask } from '../factory/store'
import { runtimeEnv } from '@/lib/env/server'
import type { Actor } from './subagents'
import { isTerminalRunStatus, isTimestampLive, sha256Hex, type ThreadMachineActionResult, type ThreadMachineRecord } from './machine-types'
import {
  applyTxBudget, budgetUntil, isUnclaimedNeverStartedRun, isUnclaimedQueuedRun, lockPolicy,
  THREAD_MACHINE_SQL, type threadDesktop, type threadMachineProvider,
} from './thread-machines'
import { endStopRequestedRun, isTransferredStandaloneMachine, unboundAllocation } from './thread-machine-actions'

export type EnsureThreadMachineProvider = typeof threadMachineProvider & {
  selectEnvironmentSnapshot?: typeof import('../project-resources/environment-snapshots').readyEnvironmentSnapshot
  state?: (sandboxId: string, ownerId: string, budget?: RuntimeBudget) => Promise<string>
}

type QuestionRuntimeUpgrade = { taskId: string; attemptId: string; requestEpoch: string; stage: string; candidateId: string | null; receiptId: string; receiptDigest: string }

type UnclaimedQuestionRuntimeRecovery = {
  taskId: string; taskRevision: number; requestEpoch: string; questionRevision: number
  answerFingerprint: string; receiptDigest: string
  continuation: NonNullable<Awaited<ReturnType<typeof unclaimedPlanQuestionContinuation>>>
}

export type ProvisionContext = {
  standalone?: boolean; reconnectAllocation?: boolean; retainedStopAcknowledged?: boolean
  pool: Pool; client: PoolClient; actor: Actor; runId: string; leaseId: string
  provider: EnsureThreadMachineProvider; desktop: typeof threadDesktop; refreshRuntime: boolean
  timings: ReturnType<typeof cloudStartupPhases>
  refreshDeadline?: number; refreshBudget?: RuntimeBudget
  refreshPhase: RuntimeRefreshPhase; parallelFailurePhase?: RuntimeRefreshPhase
  exactQuestionMachine: boolean; retainedSandboxId?: string; upgradeRetainedRuntime: boolean
  questionRuntimeUpgrade?: QuestionRuntimeUpgrade
  unclaimedQuestionRecovery: UnclaimedQuestionRuntimeRecovery | null
  unclaimedRuntimeSwitchStarted: boolean; selectEnvironmentSnapshot: boolean
  reservedStartLease: boolean; preparingEnvironment: boolean
  runtimeRollback?: () => Promise<void>; verifyRefreshedRuntime?: () => Promise<unknown>
  workerBroker?: WorkerBootstrapBroker
  portableTransfer: { archive: Awaited<ReturnType<typeof loadTaskWorkspaceArchive>> }
  run?: any; machine?: ThreadMachineRecord; sandbox?: Sandbox
  anonymousFreshMachine?: boolean; expectedSha?: string; sourceSha?: string
  officialKind?: CloudTemplateKind | null; origin?: URL; handoff?: string; directory?: string; publish?: string
  registrationWaiting?: boolean; onRegistrationOutput?: (chunk: string) => void
}

export async function abortStoppedQueuedRun(st: ProvisionContext, operationId: string | undefined): Promise<never> {
  const retain = st.standalone && await isTransferredStandaloneMachine(st.client, st.actor, st.runId)
  const stale = await endStopRequestedRun(st.client, st.actor, st.runId, undefined, retain)
  st.retainedStopAcknowledged = retain
  await afterRunEnded(st.actor.userId, st.runId)
  if (stale) {
    await st.provider.kill(stale, st.actor.userId)
    await settleE2BAwakeInterval(st.actor.userId, stale)
    if (operationId) await recordCancelledThreadSessionEnd(st.pool, { runId: st.runId, ownerId: st.actor.userId, workspaceId: st.actor.workspaceId, sandboxId: stale, operationId })
  }
  throw new ComputerError(409, 'Thread stopped')
}

export async function lockPolicyAndQuestions(st: ProvisionContext, opts: { recovery?: boolean; upgradeQuestionId?: string }) {
  if (!opts.recovery && !opts.upgradeQuestionId) return
  await lockPolicy(st.client, st.actor.workspaceId)
  if (opts.recovery && st.unclaimedQuestionRecovery)
    await lockUnclaimedQuestionRuntimeRecovery(st.client, st.actor, st.runId, st.unclaimedQuestionRecovery)
  if (opts.upgradeQuestionId && st.questionRuntimeUpgrade)
    await lockQuestionRuntimeUpgrade(st.client, st.actor, st.runId, opts.upgradeQuestionId, st.questionRuntimeUpgrade)
}

/** Display :1 and its driver lease, published under the workspace policy lock so a
 * concurrent policy change (ComputerStore.setPolicy) cannot be overwritten with an older version.
 * No person can watch or take over a thread desktop (decision 1050): the lease is never controlled. */
export async function startThreadDesktop(pool: Pool, actor: Actor, runId: string, leaseId: string, sandbox: Sandbox, runtime: typeof threadDesktop, budget?: RuntimeBudget) {
  await runtime.startDesktop(sandbox, 1, true, budget)
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout = '5s'")
    await lockPolicy(client, actor.workspaceId)
    const machine = (await client.query('SELECT "botId",epoch FROM thread_machines WHERE "runId"=$1 AND "workerLeaseId"=$2 AND state<>\'ended\'', [runId, leaseId])).rows[0]
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    const policy = (await client.query('SELECT permission,version FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]
    await runtime.syncDesktopLease(sandbox, { botId: machine.botId, ownerId: actor.userId, display: 1, epoch: machine.epoch, controlledBy: null, controlUntil: 0, computerAllowed: computerPermission(policy?.permission) === 'allow', policyVersion: Number(policy?.version ?? 0) }, budget)
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

/** Maintenance uses the existing answer/recovery receipt for every stage. Lock
 * the task/question before the run, matching answer, claim and cancellation. */
export async function lockQuestionRuntimeUpgrade(tx: PoolClient, actor: Actor, runId: string, questionId: string, expected?: QuestionRuntimeUpgrade): Promise<QuestionRuntimeUpgrade> {
  const unavailable = (): never => { throw new ComputerError(409, 'Original question runtime is no longer current') }
  const { rows: [identity] } = await tx.query('SELECT "taskId" FROM factory_questions WHERE id=$1 AND "userId"=$2 AND "continuationRunId"=$3', [questionId, actor.userId, runId])
  if (!identity) return unavailable()
  const { rows: [task] } = await tx.query('SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE', [identity.taskId, actor.userId])
  if (!task || task.status !== 'running') return unavailable()
  const { rows } = await tx.query(THREAD_MACHINE_SQL.questionUpgradeDetails, [questionId, actor.userId, task.id, task.attemptId, task.stage, task.candidateId, actor.workspaceId, runId])
  if (rows.length !== 1) return unavailable()
  const { question: q, run, origin, eventId, request, result } = rows[0], saved = result?.task
  const taskFieldsMatch = saved && saved.status === 'running' &&
    (['id', 'userId', 'issueId', 'botId', 'sourceEventId', 'attemptId', 'stage', 'candidateId'] as const).every(key => saved[key] === task[key])
  if (!q.answer || q.answer.userId !== actor.userId || q.answer.source !== q.answerSource ||
    questionFingerprint(q.answer) !== q.answerFingerprint || request?.userId !== actor.userId ||
    result?.questionId !== q.id || result.originRunId !== origin.id || result.originSessionId !== q.originSessionId ||
    result.continuationRunId !== runId || !taskFieldsMatch ||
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

/** A failed claim owns the retained VM, but never acquired a native SID. The
 * same immutable spec receipt used by recovery is the only authority to
 * maintain that VM. Lock task/question before run/machine, as settle does. */
export async function lockUnclaimedQuestionRuntimeRecovery(client: PoolClient, actor: Actor, runId: string,
  expected?: UnclaimedQuestionRuntimeRecovery): Promise<UnclaimedQuestionRuntimeRecovery | null> {
  const unavailable = (): null => {
    if (expected) throw new ComputerError(409, 'Original question runtime is no longer current')
    return null
  }
  const { rows: [task] } = await client.query<FactoryTask>(THREAD_MACHINE_SQL.unclaimedQuestionTask, [runId, actor.userId, actor.workspaceId])
  if (!task) return unavailable()
  const { rows: [question] } = await client.query(`SELECT revision,"answerFingerprint",id FROM factory_questions
    WHERE "taskId"=$1 AND "userId"=$2 AND "continuationRunId"=$3 AND stage='spec' AND status='blocked'
      AND "candidateId" IS NULL FOR SHARE`, [task.id, actor.userId, runId])
  if (!question) return unavailable()
  const continuation = await unclaimedPlanQuestionContinuation(client, task, runId)
  if (!continuation || continuation.continuationAttemptId !== task.attemptId || continuation.questionId !== question.id) return unavailable()
  // A historical definition can predate executionIdentity. Keep this device
  // fence explicit, including the transaction that publishes new credentials.
  const device = await client.query(THREAD_MACHINE_SQL.unclaimedQuestionDevice, [runId, actor.userId])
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

async function executeMaintenanceSwitch(
  ctx: ProvisionContext,
  action: 'switch' | 'rollback',
  release: Awaited<ReturnType<typeof stageOfficialWorkerRelease>>,
  budget = ctx.refreshBudget,
) {
  const { client, actor, runId, leaseId, run, machine, sandbox } = ctx
  await client.query('BEGIN')
  try {
    await applyTxBudget(client, budget)
    // The cloud claim path uses this same lock: staging happens before it;
    // only the bounded stop/switch window blocks new claims.
    await lockPolicy(client, actor.workspaceId)
    if (ctx.unclaimedQuestionRecovery && action === 'switch')
      await lockUnclaimedQuestionRuntimeRecovery(client, actor, runId, ctx.unclaimedQuestionRecovery)
    if (ctx.questionRuntimeUpgrade)
      await lockQuestionRuntimeUpgrade(client, actor, runId, run.questionContinuation.questionId, ctx.questionRuntimeUpgrade)
    const { rows: [maintenanceRun] } = await client.query(THREAD_MACHINE_SQL.lockRun, [runId, actor.userId])
    if (ctx.upgradeRetainedRuntime) {
      if (!maintenanceRun || !isUnclaimedQueuedRun(maintenanceRun)) throw new ComputerError(409, 'Retained task runtime is no longer queued')
      if (action === 'switch') await revalidateExecutionIdentity(client, maintenanceRun)
    }
    const held = await client.query(THREAD_MACHINE_SQL.maintenanceHeld, [
      runId, actor.userId, actor.workspaceId, sandbox!.sandboxId, machine!.deviceId, leaseId, ctx.upgradeRetainedRuntime,
      Boolean(ctx.unclaimedQuestionRecovery && ctx.unclaimedRuntimeSwitchStarted && action === 'rollback'),
    ])
    if (!held.rowCount) throw new ComputerError(409, 'Task runtime is busy or its ownership changed')
    if (ctx.unclaimedQuestionRecovery && action === 'switch') ctx.unclaimedRuntimeSwitchStarted = true
    await switchOfficialWorkerRelease(sandbox!, release, { deviceId: machine!.deviceId ?? '', workspaceId: actor.workspaceId, operationId: leaseId }, action, undefined, budget)
    await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1 AND "userId"=$2', [machine!.deviceId, actor.userId])
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error }
}

export async function runWorkerRefreshMaintenance(ctx: ProvisionContext, upgradeQuestion: boolean) {
  const { pool, client, actor, runId, leaseId, run, machine, sandbox } = ctx
  if (ctx.upgradeRetainedRuntime && upgradeQuestion) {
    // Same VM, native CLI data and child. Only an idle Mikka worker moves
    // to the published release; a claimed continuation keeps its process.
    ctx.refreshDeadline = Date.now() + 240_000
    ctx.refreshBudget = budgetUntil(ctx.refreshDeadline)
    ctx.refreshPhase = ctx.timings.next('stage_admission')
    await client.query('BEGIN')
    await applyTxBudget(client, ctx.refreshBudget)
    await lockPolicy(client, actor.workspaceId)
    ctx.questionRuntimeUpgrade = await lockQuestionRuntimeUpgrade(client, actor, runId, run.questionContinuation.questionId)
    const { rows: [current] } = await client.query(THREAD_MACHINE_SQL.lockRun, [runId, actor.userId])
    if (!current || !isUnclaimedNeverStartedRun(current)) throw new ComputerError(409, 'Original question runtime is busy')
    await revalidateExecutionIdentity(client, current)
    const fenced = await client.query(THREAD_MACHINE_SQL.questionUpgradeFence, [runId, actor.userId, actor.workspaceId, sandbox!.sandboxId, machine!.deviceId, leaseId])
    if (!fenced.rowCount) throw new ComputerError(409, 'Original question runtime is busy or its ownership changed')
    await client.query('COMMIT')
  }
  ctx.refreshPhase = ctx.timings.next('stage_admission')
  if (ctx.unclaimedQuestionRecovery) {
    await client.query('BEGIN')
    await applyTxBudget(client, ctx.refreshBudget)
    await lockPolicyAndQuestions(ctx, { recovery: true })
    await client.query('COMMIT')
  }
  // Refuse busy/foreign machines before fetching or building any release.
  const idle = await pool.query(THREAD_MACHINE_SQL.maintenanceIdle, [runId, actor.userId, actor.workspaceId, sandbox!.sandboxId, leaseId, ctx.upgradeRetainedRuntime])
  if (!idle.rowCount) throw new ComputerError(409, 'Task runtime is busy')
  ctx.refreshPhase = ctx.timings.next('stage_release')
  if (!ctx.officialKind) throw new ComputerError(409, 'Verified cloud template required')
  const release = await stageOfficialWorkerRelease(sandbox!, ctx.officialKind, ctx.sourceSha!, runtimeEnv(), undefined, ctx.refreshBudget)
  ctx.runtimeRollback = async () => {
    // Staging alone did not switch the worker. Once a switch may have
    // started, restore under this lease even if its answer/permission was
    // revoked; forward work still revalidates the full question receipt.
    if (!ctx.unclaimedQuestionRecovery || ctx.unclaimedRuntimeSwitchStarted)
      await executeMaintenanceSwitch(ctx, 'rollback', release, budgetUntil(Date.now() + 30_000))
  }
  ctx.refreshPhase = ctx.timings.next('switch_release')
  await executeMaintenanceSwitch(ctx, 'switch', release)
  ctx.verifyRefreshedRuntime = () => switchOfficialWorkerRelease(
    sandbox!, release, { deviceId: machine!.deviceId ?? '', workspaceId: actor.workspaceId, operationId: leaseId },
    'verify', undefined, ctx.refreshBudget,
  )
  ctx.refreshPhase = ctx.timings.next('read_refreshed_worker')
  const refreshedSha = (await sandbox!.files.read('/opt/mikka/worker-source-sha', { user: 'root', ...runtimeRequestOptions(ctx.refreshBudget) })).trim()
  ctx.refreshPhase = ctx.timings.next('verify_refreshed_worker')
  if (!ctx.expectedSha || refreshedSha !== ctx.expectedSha) throw new Error('Worker version mismatch')
}

async function commitCredentialBootstrap(ctx: ProvisionContext, deviceId: string, repoId: string, tokenSha256: string) {
  const { client, actor, runId, leaseId, run } = ctx
  await client.query('BEGIN')
  await applyTxBudget(client, ctx.refreshBudget)
  await lockPolicyAndQuestions(ctx, {
    recovery: Boolean(ctx.unclaimedQuestionRecovery),
    upgradeQuestionId: ctx.questionRuntimeUpgrade ? run.questionContinuation.questionId : undefined,
  })
  // Provision and end both lock the parent run before its machine.
  const current = (await client.query(ctx.refreshRuntime ? THREAD_MACHINE_SQL.lockRunWithStop : THREAD_MACHINE_SQL.lockRun, [runId, actor.userId])).rows[0]
  const activeLease = await client.query('SELECT 1 FROM thread_machines WHERE "runId"=$1 AND "workerLeaseId"=$2 AND state<>\'ended\' FOR UPDATE', [runId, leaseId])
  if (!activeLease.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
  if (ctx.questionRuntimeUpgrade && !isUnclaimedNeverStartedRun(current)) throw new ComputerError(409, 'Original question runtime is busy')
  if (ctx.exactQuestionMachine && current.stopRequestedAt) throw new ComputerError(409, 'Thread stopped')
  if (ctx.retainedSandboxId && !ctx.refreshRuntime) {
    if (!isUnclaimedQueuedRun(current)) throw new ComputerError(409, 'Retained task runtime is no longer queued')
    await revalidateExecutionIdentity(client, current)
  }
  if (ctx.refreshRuntime) {
    if (!isTerminalRunStatus(current.status) || current.status !== run.status || current.registrationStopRequestedAt !== run.registrationStopRequestedAt ||
      (ctx.exactQuestionMachine && (current.status !== 'failed' || current.sessionId !== run.sessionId)))
      throw new ComputerError(409, 'Task runtime is busy or its ownership changed')
  } else if (ctx.exactQuestionMachine && current.status !== 'queued') {
    if (!['preparing', 'running', 'waiting_input'].includes(current.status) || !isTimestampLive(current.leaseExpiresAt))
      throw new ComputerError(409, 'Question continuation unavailable')
    await client.query('UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1 AND "workerLeaseId"=$2', [runId, leaseId])
    await client.query('COMMIT')
    return { alreadyRunning: true as const }
  }
  let definition = current.agentDefinition
  const admission = definition?.repositoryAdmission
  if (current.status === 'queued' && admission) {
    if ((admission.workspaceId != null && (admission.workspaceId !== current.workspaceId || current.workspaceId !== actor.workspaceId)) ||
      !matchesRepositoryAdmission(admission, {
        userId: actor.userId, issueId: current.issueId, deviceId: current.deviceId, agentId: current.agentId,
        remoteKey: run.repoPath, remoteUrl: run.remoteUrl, targetBranch: admission.targetBranch,
        workspaceId: admission.workspaceId, workspaceLinked: admission.workspaceLinked, requestEventId: admission.requestEventId,
      })) throw new ComputerError(409, 'Repository authority unavailable')
    // Host-owned relocation changes the executor, never the admitted repository or branch.
    definition.repositoryAdmission = { ...admission, deviceId }
  }
  const issuedCredential = await prepareThreadRegistration(client, {
    runId, deviceId, repoId, ownerId: actor.userId, workspaceId: actor.workspaceId,
    repoPath: run.repoPath, baseBranch: run.baseBranch, verifyCommand: run.verifyCommand, remoteUrl: run.remoteUrl,
    tokenId: randomUUID(), tokenSha256,
  })
  definition = await rebindExecutionDevice(client, { ...current, agentDefinition: definition }, deviceId)
  await client.query(THREAD_MACHINE_SQL.updateQueuedRunBinding, [runId, deviceId, repoId, actor.userId, definition ? JSON.stringify(definition) : null])
  await client.query(`UPDATE factory_attempts SET output=jsonb_set(jsonb_set(output,'{check,deviceRepoId}',to_jsonb($2::text)),'{check,environment}',to_jsonb($3::text))
    WHERE "runId"=$1 AND stage IN ('review','verify') AND output ? 'check'`, [runId, repoId, `device:${deviceId}`])
  await client.query('COMMIT')
  return { alreadyRunning: false as const, current, definition, handoffStartedAt: issuedCredential.now as Date }
}

async function waitForLegacyWorkerRegistration(ctx: ProvisionContext, deviceId: string, tokenSha256: string, handoffStartedAt: Date) {
  const { pool, actor } = ctx
  ctx.registrationWaiting = true
  ctx.refreshPhase = ctx.timings.next('worker_register')
  const deadline = Math.min(Date.now() + 30_000, ctx.refreshDeadline ?? Infinity)
  // boundary-fallback: PostgreSQL LISTEN channel is optional; fall back to 500ms polling loop until registration deadline
  const registration = await subscribeShared(pool, DEVICE_REGISTRATION_CHANNEL, [deviceId]).catch(() => null)
  let ready = false
  try {
    do {
      ctx.refreshBudget?.(1)
      registration?.reset()
      ready = Boolean((await pool.query('SELECT 1 FROM devices d JOIN device_tokens t ON t."boundDeviceId"=d.id WHERE d.id=$1 AND d."ownerId"=$2 AND d."lastSeenAt">=$3 AND t."tokenHash"=$4 AND t."revokedAt" IS NULL AND t."lastUsedAt">=$3',
        [deviceId, actor.userId, handoffStartedAt, tokenSha256])).rowCount)
      if (ready) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      if (!registration || registration.lost) await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
      else await registration.next(remaining)
    } while (!ready && Date.now() < deadline)
  } finally { registration?.close() }
  if (!ready) throw new Error('Thread worker did not register')
}

export async function publishAndRegisterThreadWorker(ctx: ProvisionContext): Promise<ThreadMachineActionResult & { registeredStandalone?: boolean }> {
  const { pool, client, actor, runId, leaseId, run, machine, sandbox } = ctx
  const deviceId = machine!.deviceId ?? randomUUID()
  const repoId = machine!.repoId ?? randomUUID()
  const credential = `orv_${randomBytes(32).toString('base64url')}`
  const tokenSha256 = sha256Hex(credential)
  ctx.refreshPhase = ctx.timings.next('credential_bootstrap')
  const committed = await commitCredentialBootstrap(ctx, deviceId, repoId, tokenSha256)
  if (committed.alreadyRunning) return { runId, state: 'running' }
  const { current, definition, handoffStartedAt } = committed
  ctx.refreshPhase = ctx.timings.next('publish_bootstrap')
  const protectionBypass = vercelPreviewProtectionBypass(ctx.origin!.toString())
  const bootstrap = JSON.stringify({ deviceId, workspaceId: actor.workspaceId, credential, server: ctx.origin!.toString(),
    traceContext: captureTraceContext({ runId }), tracing: daemonTraceSettings(),
    ...(protectionBypass ? { protectionBypass } : {}) })
  const initialRun = ctx.refreshRuntime ? '' : JSON.stringify({ version: 1, runId, bootstrapSha256: sha256Hex(bootstrap) })
  const hint = anonymousStartupHint({
    freshTask: firstAnonymousTask({ created: Boolean(ctx.anonymousFreshMachine), refresh: ctx.refreshRuntime, retained: Boolean(ctx.retainedSandboxId), question: ctx.exactQuestionMachine }, current),
    runId, bootstrap, kind: current.kind, repository: run.repoPath, definition, userId: actor.userId, botId: current.botId,
  })
  const uploads = [
    { path: ctx.handoff!, data: bootstrap }, { path: `${ctx.handoff!}.run`, data: initialRun },
    { path: `${ctx.handoff!}.claude`, data: definition?.harness === 'claude_code' ? hint : '' },
    { path: `${ctx.handoff!}.codex`, data: definition?.harness === 'codex' ? hint : '' },
  ]
  if (ctx.workerBroker?.active) ctx.workerBroker.assertAwaitingUpload()
  await sandbox!.files.write(uploads, { user: 'root', useOctetStream: false, ...runtimeRequestOptions(ctx.refreshBudget) })
  if (ctx.standalone && !ctx.refreshRuntime) {
    // Upload can outlive the reservation. Check both publication paths
    // before either one can wake a daemon that has already been replaced.
    const publication = new PgDialect().sqlToQuery(sql`SELECT 1 FROM thread_machines m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId"
      WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
        AND m."sandboxId"=${sandbox!.sandboxId} AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">clock_timestamp()
        AND m.state<>'ended' AND m."deviceId"=${deviceId} AND m."repoId"=r."deviceRepoId" AND r."deviceId"=m."deviceId"
        AND r.status='queued' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL`)
    if (!(await client.query(publication.sql, publication.params)).rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
  }
  ctx.refreshPhase = ctx.timings.next('start_worker')
  try {
    if (ctx.workerBroker?.active) await ctx.workerBroker.commit(uploads, { deviceId, workspaceId: actor.workspaceId, tokenSha256 })
    const publication = ctx.workerBroker?.active
      ? await ctx.workerBroker.result
      : await sandbox!.commands.run(`install -d -o user -g user -m 700 /home/user/.mikka ${ctx.directory!} && ${registrationCommand({
      directory: ctx.directory!, deviceId, workspaceId: actor.workspaceId, workerSha: ctx.expectedSha ?? '', tokenSha256,
      publish: ctx.publish!, wake: `runuser -u user -- sh -c ${quoteShell(CLOUD_PRELOADER_WAKE_COMMAND)}`,
      wakeReceipt: CLOUD_PRELOADER_WAKE_RECEIPT,
      start: `runuser -u user -- sh -c ${quoteShell(workerCommand(CLOUD_WORKER_COMMAND))}`,
      timeoutMs: ctx.refreshBudget ? ctx.refreshBudget(30_000) : 30_000,
    })}`, { user: 'root', ...runtimeCommandOptions(40_000, ctx.refreshBudget), onStdout: ctx.onRegistrationOutput })
    const messages = publication.stdout.split('\n')
    if (messages.includes(REGISTRATION_LEGACY)) await waitForLegacyWorkerRegistration(ctx, deviceId, tokenSha256, handoffStartedAt)
    else if (!messages.includes(REGISTRATION_COMPLETE)) throw new Error('Thread worker did not register')
    if (!ctx.registrationWaiting) ctx.refreshPhase = ctx.timings.next('worker_register')
  } catch (error) {
    if (!ctx.registrationWaiting) throw error
    const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
    // boundary-fallback: saving diagnostic worker log tail must not mask the worker registration timeout error
    await saveWorkerTail(pool, runId, await readWorkerTail(async () => sandbox!), mask, ctx.refreshRuntime ? undefined : 'Thread worker did not register').catch(() => undefined)
    throw new Error('Thread worker did not register', { cause: error })
  }
  await ctx.workerBroker?.close()
  ctx.refreshPhase = ctx.timings.next('verify_runtime')
  if (ctx.verifyRefreshedRuntime) await ctx.verifyRefreshedRuntime()
  ctx.refreshPhase = ctx.timings.next('finish')
  ctx.refreshBudget?.(1)
  const finished = await finishThreadRegistration(client, runId, leaseId, deviceId, tokenSha256, handoffStartedAt,
    ctx.refreshRuntime ? { status: current.status, stopRequestedAt: current.registrationStopRequestedAt } : undefined)
  if (!finished.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
  taskActivityChanged(pool, runId)
  await runChanged(pool, runId)
  logThreadLifecycle(finished.rows[0], { phase: finished.rows[0].lifecycle.phase, reason: finished.rows[0].lifecycle.phase, provider: 'running', deadline: Date.now(), computeSeconds: finished.rows[0].computeSeconds })
  return { runId, state: 'running', registeredStandalone: ctx.standalone && !ctx.refreshRuntime }
}
