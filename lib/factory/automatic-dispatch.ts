import 'server-only'
import { frozenThreadRepositories } from '../project-resources/startup-repositories'
import { sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { queueFactoryRun } from '@/lib/agent-runs'
import { queueCloudRun } from '@/lib/computer/queue-run'
import { ensureRecordedBotHarnessRuntime } from '@/lib/computer/bot-runtime-records'
import { sameAccountEntry, threadRunModel, type RunModel } from '@/lib/computer/run-model'
import { deviceSessionOpenSql } from '@/lib/device-presence'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { tiptapToText } from '@/lib/tiptap-text'
import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding } from './dispatch'
import { configureFactoryCheck } from './checks'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { observeFactoryProfileDispatch } from './reconcile'
import { FactoryError } from './contract'
import { notifyDeviceWork } from '../device-gateway-notify'
import type { createFactoryStore, FactoryTask } from './store'
import { assertRecoveredCheck, type FrozenFactoryCheck } from './check-start-recovery'
import { agentRuns, deviceRepos, devices, factoryAttempts, factoryCandidates, threads } from '../db/schema'
import { pgStatement } from '../tenant-data/pg-statement'
import { runOriginEntrySchema } from '../run-origin'
import { executionRouteForRun } from './execution-route'
import type { PausedPlanner } from './approved-spec-handoff'

type FactoryStore = ReturnType<typeof createFactoryStore>
type ProfileChoice = Awaited<ReturnType<typeof import('./agent-profile').resolveAgentProfileDispatch>>
type RunOriginEntry = ReturnType<typeof runOriginEntrySchema.parse>
type RepositoryThread = { threadId: string; environmentId: string | null; threadRelation: 'side' | null }

/** Provider I/O boundary; no model input selects these callbacks. */
export const factoryAutomaticRuntime = {
  park: async (pool: Pool, actor: { userId: string; workspaceId: string }, runId: string, nextRunId?: string, existing?: PoolClient) => {
    const { parkThreadMachine, retainThreadMachineForHandoff } = await import('@/lib/cloud-computer/thread-machines')
    if (nextRunId && await retainThreadMachineForHandoff(pool, actor, runId, nextRunId, existing)) return
    await parkThreadMachine(pool, actor, runId, undefined, existing)
  },
  // The durable Factory workflow owns its lifecycle; do not spawn a second,
  // non-idempotent child workflow from its retried handoff step.
  start: async (actor: { userId: string; workspaceId: string }, runId: string, planner?: PausedPlanner) =>
    (await import('@/lib/run-leases')).startThreadMachine(actor, runId, false, planner),
  enqueue: async (_pool: Pool, actor: { userId: string; workspaceId: string }, previousRunId: string | null, runId: string) => {
    const [{ start }, { factoryCloudStageHandoff }] = await Promise.all([import('workflow/api'), import('@/workflows/factory-stage/workflow')])
    await start(factoryCloudStageHandoff, [actor, previousRunId, runId])
  },
}

async function assertFrozenDispatch(tx: PoolClient, task: FactoryTask, checkStart: FrozenFactoryCheck, runId: string) {
  const { rows: [queued] } = await tx.query(`SELECT r.*,a.output->'check' AS "checkAssignment" FROM factory_attempts a
    JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1 AND a."taskId"=$2 AND r.id=$3`, [task.attemptId, task.id, runId])
  if (!queued) throw new FactoryError('factoryCheckBindingMismatch')
  assertRecoveredCheck(checkStart, queued, queued.checkAssignment)
}

async function repairFailedReviewIfAllowed(tx: PoolClient, store: FactoryStore, task: FactoryTask): Promise<FactoryTask | null> {
  if (task.status !== 'failed' || task.stage !== 'review') return task
  const { rows: [attempt] } = await tx.query('SELECT output FROM factory_attempts WHERE id=$1', [task.attemptId])
  if (attempt?.output?.completion?.trustedFailureProvenance !== true) return task
  try { await checkFactoryRepairBudget(tx, task) }
  catch (error) {
    if (!(error instanceof FactoryError) || error.code !== 'factoryRecoveryBudgetExceeded') throw error
    await tx.query(`UPDATE factory_attempts SET output=output || '{"reasonCode":"repair_budget_exhausted"}'::jsonb WHERE id=$1`, [task.attemptId])
    return null
  }
  const { factoryEventId } = await import('./event-id')
  return (await store.apply(task.userId, factoryBinding(task), factoryEventId('check-repair', task.attemptId), { action: 'repair', reason: task.reason.slice(0, 4000) }, tx)).task
}

async function readDispatchSource(tx: PoolClient, task: FactoryTask, checkStart: FrozenFactoryCheck | undefined, revision: boolean, run: Record<string, any>) {
  const predecessorThread = checkStart ? sql`${checkStart.run.thread_id ?? null}::uuid` : sql`r.thread_id`
  const { rows: [source] } = await tx.query(...pgStatement(sql`SELECT r.*,repo."remoteUrl",d.kind AS "deviceKind",b."botId" AS "runtimeBotId",b."workspaceId" AS "runtimeWorkspaceId",
      th.id AS "sourceThreadId",th.environment_id AS "sourceEnvironmentId",
      EXISTS (SELECT 1 FROM ${factoryCandidates} c WHERE c.id=${task.candidateId}
        AND c."taskId"=f."taskId" AND c."runId"=r.id) AS "producedCandidate"
    FROM ${factoryAttempts} f JOIN ${agentRuns} r ON r.id=f."runId"
    LEFT JOIN ${threads} th ON th.id=${predecessorThread} AND th.owner_id=r."userId" AND th.workspace_id=r."workspaceId"
      AND th.issue_id=r."issueId" AND th.kind='work' AND th.archived_at IS NULL
    JOIN ${devices} d ON d.id=r."deviceId"
    JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId"
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    WHERE f."taskId"=${task.id} AND f.stage IN ('execute','spec') ORDER BY f.position DESC LIMIT 1`))
  const workspaceId = task.workspaceId
  // The runtime join must not shadow the run's persisted tenant (it is
  // absent for local runs). Every later role and recovery selection keeps
  // the task/run tenant, including a botless shared task.
  if (!source || !workspaceId || source.threadRelation === 'fork' || source.workspaceId !== workspaceId || source.userId !== task.userId || source.issueId !== task.issueId ||
    // A completed source may have released its live cloud binding. The
    // persisted run/task tenant remains authoritative; only a binding that
    // still exists can contradict it.
    (source.deviceKind === 'cloud' && source.runtimeWorkspaceId != null && source.runtimeWorkspaceId !== workspaceId)) throw new FactoryError('factoryRunMismatch')
  if (revision && (source.id !== run.id || source.kind !== 'plan')) throw new FactoryError('factoryRunMismatch')
  const check = task.stage === 'review'
  if (checkStart && (!check || checkStart.run.threadRelation === 'fork' || checkStart.taskId !== task.id || checkStart.candidateId !== task.candidateId ||
      checkStart.sourceEventId !== task.sourceEventId || checkStart.attemptId === task.attemptId ||
      checkStart.run.agentDefinition.executionIdentity.workspaceId !== workspaceId))
    throw new FactoryError('factoryCheckBindingMismatch')
  const sourceEntry = runOriginEntrySchema.safeParse({ origin: source.origin, originRef: source.originRef })
  if (!sourceEntry.success) throw new FactoryError('factoryRunMismatch')
  const runtimeBotId = source.runtimeBotId ?? source.botId
  if (source.deviceKind === 'cloud' && !runtimeBotId) throw new FactoryError('factoryRunMismatch')
  if (check && !source.producedCandidate) throw new FactoryError('factoryCheckBindingMismatch')
  return { source, workspaceId, runtimeBotId, origin: sourceEntry.data.origin, originRef: sourceEntry.data.originRef }
}

async function assertWatchdogRecoveryAvailable(tx: PoolClient, task: FactoryTask, source: Record<string, any>, recovery: Record<string, any>, harness: string) {
  if (recovery.requestEpoch !== task.sourceEventId || recovery.previousRunId !== source.id)
    throw new FactoryError('factoryRecoveryExecutorUnavailable')
  // A watchdog retry continues the admitted execution. It cannot choose a
  // different computer, Agent, checkout, or account on the owner's behalf.
  if (source.deviceKind === 'cloud') return
  const available = await tx.query(`SELECT 1 FROM agents a
    JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=a."userId"
    JOIN device_repos r ON r."deviceId"=d.id AND r."userId"=a."userId"
    WHERE a."userId"=$1 AND d.id=$2 AND a.id=$3 AND r.id=$4 AND a.harness=$5
      AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
      AND d."protocolVersion">=$6 AND ${deviceSessionOpenSql('d')}`,
  [task.userId, source.deviceId, source.agentId, source.deviceRepoId, harness, DAEMON_PROTOCOL_VERSION])
  if (!available.rowCount) throw new FactoryError('factoryRecoveryExecutorUnavailable')
}

async function dispatchLocalStage(
  pool: Pool,
  store: FactoryStore,
  tx: PoolClient,
  params: {
    task: FactoryTask; source: Record<string, any>; checkStart?: FrozenFactoryCheck; profileChoice?: ProfileChoice
    inheritedPolicy: Partial<RunModel>; selection: Partial<RunModel>; repositoryThread?: RepositoryThread
    previousRunId?: string; check: boolean; note?: string; origin: RunOriginEntry['origin']
    originRef?: RunOriginEntry['originRef']; retry?: { attempt: number }
  },
) {
  const { task, source, checkStart, profileChoice, inheritedPolicy, repositoryThread, previousRunId, check, note, origin, originRef, retry } = params
  let { selection } = params
  let agentId = checkStart?.run.agentId ?? source.agentId
  let deviceId = checkStart?.run.deviceId ?? source.deviceId
  let deviceRepoId = checkStart?.run.deviceRepoId ?? source.deviceRepoId
  if (profileChoice) {
    const target = profileChoice.target
    if (target.kind !== 'device') throw new FactoryError('factoryCheckHarnessUnavailable')
    agentId = target.agentId
    deviceId = target.deviceId
    deviceRepoId = (await ensureDeviceRepository(task.userId, target.deviceId, source.remoteUrl, tx)).id
    const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
    selection = { ...inheritedPolicy, model: target.model, agentProfile: profileChoice.agentProfile,
      modelDispatch: workerModelDispatchFromTarget(target, { mode: profileChoice.selectionMode ?? 'preference', location: 'local' }),
      ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
      ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}) }
  }
  const dispatch = createFactoryDispatch(pool, store, (client, userId, input, botId, context) => queueFactoryRun(client, userId, input, botId, { ...context, repositoryThread, threadRepositories: frozenThreadRepositories(source.agentDefinition?.projectExecution) }, undefined, { ...selection, origin, originRef, threadRunId: previousRunId, pinnedDeviceId: deviceId, readOnly: check || (previousRunId !== undefined && source.agentDefinition?.readOnly) }),
    checkStart ? { ...defaultFactoryDispatchAdapters, configure: { ...defaultFactoryDispatchAdapters.configure,
      review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart.selection.policyCeiling),
    } } : { ...defaultFactoryDispatchAdapters, previousRunId })
  const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId, deviceRepoId, note }, tx)
  if (checkStart) await assertFrozenDispatch(tx, task, checkStart, result.runId)
  if (retry) await tx.query('UPDATE agent_runs SET "retryOf"=$2,attempt=$3 WHERE id=$1', [result.runId, source.id, retry.attempt])
  return async () => { notifyDeviceWork(deviceId) }
}

async function dispatchCloudStage(
  pool: Pool,
  store: FactoryStore,
  tx: PoolClient,
  params: {
    task: FactoryTask; source: Record<string, any>; run: Record<string, any>; workspaceId: string; runtimeBotId: string | null
    harness: string; checkStart?: FrozenFactoryCheck; profileChoice?: ProfileChoice
    inheritedPolicy: Partial<RunModel>; selection: Partial<RunModel>; repositoryThread?: RepositoryThread
    selectStageProfile: boolean; previousRunId?: string; check: boolean; revision: boolean; note?: string
    origin: RunOriginEntry['origin']; originRef?: RunOriginEntry['originRef']; retry?: { attempt: number }
  },
) {
  const { task, source, run, workspaceId, runtimeBotId, harness, checkStart, profileChoice, inheritedPolicy, selection, repositoryThread, selectStageProfile, previousRunId, check, revision, note, origin, originRef, retry } = params
  if (!runtimeBotId) throw new FactoryError('factoryCheckHarnessUnavailable')
  const selectedHarness = checkStart?.run.agentDefinition.harness ?? (profileChoice?.target.kind === 'cloud' ? profileChoice.target.harness : harness)
  const actor = { userId: task.userId, workspaceId }
  const runtime = await ensureRecordedBotHarnessRuntime(tx, actor, runtimeBotId, selectedHarness, { freshTask: !revision })
  if (!runtime || (checkStart && runtime.agentId !== checkStart.run.agentId)) throw new FactoryError('factoryCheckHarnessUnavailable')
  if (revision && (runtime.agentId !== source.agentId || runtime.deviceId !== source.deviceId))
    throw new FactoryError('factoryRecoveryExecutorUnavailable')
  let model: Partial<RunModel> | { error: string } = selection
  if (profileChoice) {
    const target = profileChoice.target
    if (target.kind !== 'cloud') throw new FactoryError('factoryCheckHarnessUnavailable')
    const entry = target.entry.source
    if (entry.kind === 'local_cli') throw new FactoryError('factoryCheckHarnessUnavailable')
    const { bindAgentToConnection } = await import('@/lib/model-dispatch')
    const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
    model = { model: target.model, agentProfile: profileChoice.agentProfile,
      modelDispatch: workerModelDispatchFromTarget(target, { mode: profileChoice.selectionMode ?? 'preference', location: 'cloud' }),
      ...(entry.kind === 'api_key' ? { apiKeyId: entry.keyId } : entry.kind === 'credits' ? {} : { subscriptionBindingId: await bindAgentToConnection(tx,
        { ownerId: task.userId, workspaceId }, runtime.agentId, target.harness, entry.connectionId, target.model) }) }
  }
  if ('error' in model || !('model' in model) || typeof model.model !== 'string') throw new FactoryError('factoryCheckHarnessUnavailable')
  const cloudModel = model.model
  const repoId = revision ? source.deviceRepoId
    : source.remoteUrl ? (await ensureDeviceRepository(task.userId, runtime.deviceId, source.remoteUrl, tx)).id : runtime.repoId
  const { rows: [issue] } = await tx.query('SELECT title,content FROM issues WHERE id=$1', [task.issueId])
  const dispatch = createFactoryDispatch(pool, store, (client, _owner, _input, _bot, context) => queueCloudRun(pool, actor, {
    botId: runtimeBotId, issueId: task.issueId, agentId: runtime.agentId, deviceRepoId: repoId, title: issue.title, body: tiptapToText(issue.content), ...model, model: cloudModel, ...inheritedPolicy,
    providerSourceRunId: selectStageProfile && (checkStart?.run ?? source).deviceKind === 'cloud' ? (checkStart?.run ?? source).id : undefined,
    withoutBot: task.botId === null, threadRunId: previousRunId, retry, readOnly: check || (previousRunId !== undefined && source.agentDefinition?.readOnly), idempotencyKey: `factory:${context.attemptId}`,
    sourceEventId: context.sourceEventId,
    origin, originRef,
  }, client, { ...context, repositoryThread, threadRepositories: frozenThreadRepositories(source.agentDefinition?.projectExecution) }), { ...defaultFactoryDispatchAdapters, previousRunId, configure: {
    ...defaultFactoryDispatchAdapters.configure,
    review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
  } })
  const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId: runtime.agentId, deviceRepoId: repoId, note }, tx)
  if (checkStart) await assertFrozenDispatch(tx, task, checkStart, result.runId)
  return async () => {
    // A host workflow owns the handoff. Parking revokes the completed
    // worker's device token; its request must not perform the next stage's
    // database work under that now-revoked device authority.
    try { await factoryAutomaticRuntime.enqueue(pool, actor, typeof run.id === 'string' ? run.id : null, result.runId) }
    catch { await (await import('./cloud-stage-handoff')).failFactoryCloudStage(pool, actor, result.runId, 'Cloud stage handoff could not be queued') }
  }
}

/** The host queues each independent stage. */
export function automaticFactoryDispatch(pool: Pool) {
  return observeFactoryProfileDispatch(async (tx, store, currentTask, _run, checkStart) => {
    const task = await repairFailedReviewIfAllowed(tx, store, currentTask)
    if (!task) return
    const revision = task.stage === 'spec' && _run.kind === 'spec_revision'
    if (task.status !== 'pending' || (!revision && task.stage !== 'execute' && task.stage !== 'review')) return
    const { source, workspaceId, runtimeBotId, origin, originRef } = await readDispatchSource(tx, task, checkStart, revision, _run)
    const note = revision ? _run.feedback : undefined
    const check = task.stage === 'review'
    // An approved plan starts its assigned implementer with a fresh session.
    // A revision remains in the planner's own session.
    const firstImplementation = task.stage === 'execute' && source.kind === 'plan'
    const selectStageProfile = check || firstImplementation
    const previousRunId = selectStageProfile ? undefined : source.id
    // A fresh Worker inherits the producer's thread binding without inheriting its SID.
    const relation = (checkStart?.run ?? source).threadRelation
    const repositoryThread: RepositoryThread | undefined = selectStageProfile ? {
      threadId: source.sourceThreadId, environmentId: source.sourceEnvironmentId,
      threadRelation: relation === 'side' ? 'side' as const : null,
    } : undefined
    const { harness } = executionRouteForRun(source.deviceKind, source.agentDefinition)
    // The producer still supplies the candidate/runtime admission. A host-only
    // unstarted retry keeps the failed check's exact role and credential instead
    // of choosing again from the person's now-current stage preferences.
    const inheritedPolicy = checkStart ? { policyCeiling: checkStart.selection.policyCeiling }
      : source.agentDefinition?.policyCeiling ? { policyCeiling: source.agentDefinition.policyCeiling } : {}
    const prior = selectStageProfile ? null : threadRunModel(source.agentDefinition)
    if (revision && !sameAccountEntry(prior)) throw new FactoryError('factoryRecoveryExecutorUnavailable')
    const selection: Partial<RunModel> = checkStart?.selection ?? prior ?? inheritedPolicy
    // Planning never lends its identity to the implementer. Review uses the
    // Factory's configured Reviewer (or built-in reviewer) in an isolated session.
    const implementerId = firstImplementation ? await (await import('./profile-request')).plannedImplementer(tx, task) : undefined
    if (firstImplementation && !implementerId) throw new FactoryError('factorySourceMismatch')
    let reviewerId: string | undefined
    if (check && !checkStart && task.botId) {
      const bot = await (await import('../bot-settings-store')).readOwnedBotSettings(tx, { ownerId: task.userId, workspaceId }, task.botId)
      if (!bot) throw new FactoryError('factoryNotFound')
      reviewerId = bot.defaultReviewerId ?? undefined
    }
    const stageProfileId = firstImplementation ? implementerId : reviewerId
    const profileChoice = selectStageProfile && !checkStart ? await (await import('./agent-profile')).resolveAgentProfileDispatch(pool, {
      ownerId: task.userId, workspaceId, botId: task.botId,
    }, { issueId: task.issueId, stage: task.stage, profileId: stageProfileId,
      cloudPurpose: source.remoteUrl ? 'task' : 'desktop',
    }, { transaction: tx }) : undefined
    if (profileChoice?.target.kind === 'none') throw new FactoryError('factoryCheckHarnessUnavailable')
    const { rows: [pending] } = await tx.query('SELECT output,position FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id])
    const recovery = !check && pending?.output?.watchdogRecovery
    const retry = recovery ? { attempt: source.attempt + 1 } : undefined
    if (recovery) await assertWatchdogRecoveryAvailable(tx, task, source, recovery, harness)
    // An explicit role change reads that role's assignment. Every retry,
    // including one before startup, stays on its own admitted target.
    const local = profileChoice ? profileChoice.target.kind === 'device' : (checkStart?.run ?? source).deviceKind !== 'cloud'
    if (local) {
      return dispatchLocalStage(pool, store, tx, { task, source, checkStart, profileChoice, inheritedPolicy, selection, repositoryThread, previousRunId, check, note, origin, originRef, retry })
    }
    return dispatchCloudStage(pool, store, tx, { task, source, run: _run, workspaceId, runtimeBotId, harness, checkStart, profileChoice, inheritedPolicy, selection, repositoryThread, selectStageProfile, previousRunId, check, revision, note, origin, originRef, retry })
  })
}
