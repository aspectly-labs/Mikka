import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { queueFactoryRun } from '@/lib/agent-runs'
import { queueCloudRun } from '@/lib/computer/queue-run'
import { ensureRecordedBotHarnessRuntime } from '@/lib/computer/bot-runtime-records'
import { chooseCloudRunModel, chooseLocalRunModel, threadRunModel, type RunModel } from '@/lib/computer/run-model'
import { deviceSessionOpenSql } from '@/lib/device-presence'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { tiptapToText } from '@/lib/tiptap-text'
import { createFactoryDispatch, defaultFactoryDispatchAdapters, factoryBinding } from './dispatch'
import { configureFactoryCheck } from './checks'
import { profileFixedModel } from './agent-profile-definition'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { observeFactoryProfileDispatch } from './reconcile'
import { FactoryError } from './contract'
import { notifyDeviceWork } from '../device-gateway-notify'
import type { FactoryTask, createFactoryStore } from './store'
import { assertRecoveredCheck, type FrozenFactoryCheck } from './check-start-recovery'
import { candidateRecheckRound, candidateRecheckDispatchSource, refreshRecheckSource, admitRecheckSource } from './candidate-recheck'
import { withDatabaseClient } from '@/lib/db'
import { codeReviewConfiguration } from '@/lib/code-review/settings-storage'

/** Provider I/O boundary; no model input selects these callbacks. */
export const factoryAutomaticRuntime = {
  park: async (pool: Pool, actor: { userId: string; workspaceId: string }, runId: string, nextRunId?: string, existing?: PoolClient) => {
    const { parkThreadMachine, retainThreadMachineForHandoff } = await import('@/lib/cloud-computer/thread-machines')
    if (nextRunId && await retainThreadMachineForHandoff(pool, actor, runId, nextRunId, existing)) return
    await parkThreadMachine(pool, actor, runId, undefined, undefined, existing)
  },
  // The durable Factory workflow owns its lifecycle; do not spawn a second,
  // non-idempotent child workflow from its retried handoff step.
  start: async (actor: { userId: string; workspaceId: string }, runId: string) => (await import('@/lib/run-leases')).startThreadMachine(actor, runId, false),
  enqueue: async (_pool: Pool, actor: { userId: string; workspaceId: string }, previousRunId: string | null, runId: string) => {
    const [{ start }, { factoryCloudStageHandoff }] = await Promise.all([import('workflow/api'), import('@/workflows/factory-stage/workflow')])
    await start(factoryCloudStageHandoff, [actor, previousRunId, runId])
  },
}

type FactoryStore = ReturnType<typeof createFactoryStore>
type FrozenDispatchAssertion = (runId: string) => Promise<void>
type ProfileChoice = Awaited<ReturnType<typeof import('./agent-profile').resolveAgentProfileDispatch>>

async function maybeTriggerCheckRepair(tx: PoolClient, store: FactoryStore, task: FactoryTask) {
  const { rows: [attempt] } = await tx.query('SELECT output FROM factory_attempts WHERE id=$1', [task.attemptId])
  if (attempt?.output?.completion?.trustedFailureProvenance !== true) return task
  try { await checkFactoryRepairBudget(tx, task) }
  catch (error) {
    if (!(error instanceof FactoryError) || error.code !== 'factoryRecoveryBudgetExceeded') throw error
    await tx.query(`UPDATE factory_attempts SET output=output || '{"reasonCode":"repair_budget_exhausted"}'::jsonb WHERE id=$1`, [task.attemptId])
    return null
  }
  return (await store.apply(task.userId, factoryBinding(task), (await import('./event-id')).factoryEventId('check-repair', task.attemptId), { action: 'repair', reason: task.reason.slice(0,4000) }, tx)).task
}

async function loadValidatedDispatchSource(tx: PoolClient, task: FactoryTask, checkStart: FrozenFactoryCheck | undefined) {
  const { rows: [source] } = await tx.query(`SELECT r.*,repo."remoteUrl",d.kind AS "deviceKind",b."botId" AS "runtimeBotId",b."workspaceId" AS "runtimeWorkspaceId",COALESCE(r."agentDefinition"->>'harness',a.harness) AS harness
    FROM factory_attempts f JOIN agent_runs r ON r.id=f."runId"
    JOIN agents a ON a.id=r."agentId" JOIN devices d ON d.id=r."deviceId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId"
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    WHERE f."taskId"=$1 AND f.stage IN ('execute','spec') ORDER BY f.position DESC LIMIT 1`, [task.id])
  const workspaceId = task.workspaceId
  // The runtime join must not shadow the run's persisted tenant (it is
  // absent for local runs). Every later role and recovery selection keeps
  // the task/run tenant, including a botless shared task.
  if (!source || !workspaceId || source.workspaceId !== workspaceId || source.userId !== task.userId || source.issueId !== task.issueId ||
    // A completed source may have released its live cloud binding. The
    // persisted run/task tenant remains authoritative; only a binding that
    // still exists can contradict it.
    (source.deviceKind === 'cloud' && source.runtimeWorkspaceId != null && source.runtimeWorkspaceId !== workspaceId)) throw new FactoryError('factoryRunMismatch')
  const check = task.stage !== 'execute'
  if (checkStart && (!check || checkStart.taskId !== task.id || checkStart.candidateId !== task.candidateId ||
      checkStart.sourceEventId !== task.sourceEventId || checkStart.attemptId === task.attemptId ||
      checkStart.run.deviceKind !== source.deviceKind || checkStart.run.agentDefinition.executionIdentity.workspaceId !==
        (source.workspaceId ?? source.agentDefinition?.executionIdentity?.workspaceId)))
    throw new FactoryError('factoryCheckBindingMismatch')
  return { source, workspaceId, check }
}

async function dispatchEveFactoryStage(
  pool: Pool, store: FactoryStore, tx: PoolClient, task: FactoryTask, source: Record<string, any>,
  checkStart: FrozenFactoryCheck | undefined, continueImplementation: boolean, assertFrozenDispatch: FrozenDispatchAssertion,
) {
  if (source.deviceKind !== 'cloud') throw new FactoryError('eveFactoryRouteMismatch')
  const { queueEveFactoryStageRun, eveFactoryDispatchAdapters, driveEveFactoryStage, failEveFactoryStage } = await import('../eve/factory/adapter')
  const dispatch = createFactoryDispatch(pool, store, queueEveFactoryStageRun, { ...eveFactoryDispatchAdapters, configure: {
    ...eveFactoryDispatchAdapters.configure,
    review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
    verify: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
  } })
  const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId: checkStart?.run.agentId ?? source.agentId, deviceRepoId: checkStart?.run.deviceRepoId ?? source.deviceRepoId }, tx)
  await assertFrozenDispatch(result.runId)
  if (continueImplementation) await tx.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [result.runId, source.id])
  return async () => {
    try { await driveEveFactoryStage(result.runId) }
    catch (error) { await failEveFactoryStage(result.runId, error instanceof FactoryError ? error.code : 'eveFactorySessionUnavailable') }
  }
}

async function selectLocalRecoveryTarget(
  pool: Pool, tx: PoolClient, task: FactoryTask, workspaceId: string, source: Record<string, any>,
  recovery: Record<string, any>, inheritedPolicy: Partial<RunModel>,
) {
  if (recovery.requestEpoch !== task.sourceEventId || recovery.previousRunId !== source.id || !source.remoteUrl)
    throw new FactoryError('factoryRecoveryExecutorUnavailable')
  // Only devices whose session is open (lib/device-session.ts).
  const { rows: targets } = await tx.query(`SELECT a.id,d.id AS "deviceId",a.harness FROM agents a JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=a."userId"
    WHERE a."userId"=$1 AND d.enabled=true AND d.kind='local' AND d.id<>$2 AND a.harness=$3
      AND d."protocolVersion">=$4 AND ${deviceSessionOpenSql('d')}
    ORDER BY (d."deviceType"='server') DESC,d."sessionOpenedAt" DESC NULLS LAST,a.id LIMIT 5`,
  [task.userId, source.deviceId, source.harness, DAEMON_PROTOCOL_VERSION])
  const profile = source.agentDefinition?.agentProfile
  const exactEntry = profile && profileFixedModel(profile) ? profile.targetEntry
    : source.agentDefinition?.modelDispatch?.mode === 'picked' ? source.agentDefinition.modelDispatch.entry : undefined
  for (const target of targets) {
    const model = await chooseLocalRunModel(pool, { ownerId: task.userId, workspaceId, botId: task.botId }, target, source.agentDefinition?.model, exactEntry)
    if ('error' in model) continue
    const deviceRepoId = (await ensureDeviceRepository(task.userId, target.deviceId, source.remoteUrl, tx)).id
    // Retain the frozen role and selection policy, but record B's actual
    // authorized source. The queue verifies the current watchdog receipt.
    const modelDispatch = model.modelDispatch?.entry ? { ...model.modelDispatch, entry: model.modelDispatch.entry,
      mode: source.agentDefinition?.modelDispatch?.mode ?? 'preference' as const } : undefined
    if (profile && !modelDispatch) throw new FactoryError('factoryRecoveryExecutorUnavailable')
    const agentProfile = profile && modelDispatch ? profile.source === 'default'
      ? (await import('./agent-profile')).builtinAgentProfileSelection({ ownerId: task.userId, workspaceId }, modelDispatch.entry)
      : { ...structuredClone(profile), targetEntry: structuredClone(modelDispatch.entry) } : undefined
    return {
      agentId: target.id as string,
      deviceId: target.deviceId as string,
      deviceRepoId,
      selection: { ...model, modelDispatch, ...(agentProfile ? { agentProfile } : {}), ...inheritedPolicy } as Partial<RunModel>,
    }
  }
  throw new FactoryError('factoryRecoveryExecutorUnavailable')
}

async function dispatchLocalFactoryStage(
  pool: Pool, store: FactoryStore, tx: PoolClient, task: FactoryTask, workspaceId: string, source: Record<string, any>,
  checkStart: FrozenFactoryCheck | undefined, profileChoice: ProfileChoice | undefined, recovery: Record<string, any> | undefined,
  inheritedPolicy: Partial<RunModel>, initialSelection: Partial<RunModel>, check: boolean, continueImplementation: boolean,
  assertFrozenDispatch: FrozenDispatchAssertion,
) {
  let agentId = checkStart?.run.agentId ?? source.agentId, deviceId = checkStart?.run.deviceId ?? source.deviceId, deviceRepoId = checkStart?.run.deviceRepoId ?? source.deviceRepoId
  let selection = initialSelection
  if (recovery && !check) {
    const picked = await selectLocalRecoveryTarget(pool, tx, task, workspaceId, source, recovery, inheritedPolicy)
    agentId = picked.agentId; deviceId = picked.deviceId; deviceRepoId = picked.deviceRepoId; selection = picked.selection
  }
  if (profileChoice) {
    const target = profileChoice.target
    if (target.kind !== 'device') throw new FactoryError('factoryCheckHarnessUnavailable')
    agentId = target.agentId; deviceId = target.deviceId
    deviceRepoId = (await ensureDeviceRepository(task.userId, target.deviceId, source.remoteUrl, tx)).id
    const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
    selection = { ...inheritedPolicy, model: target.model, agentProfile: profileChoice.agentProfile,
      modelDispatch: workerModelDispatchFromTarget(target, { mode: profileChoice.selectionMode ?? 'preference', location: 'local', profileEffort: profileChoice.agentProfile?.effort }),
      ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
      ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}) }
  }
  const dispatch = createFactoryDispatch(pool, store, (client, userId, input, botId, context) => queueFactoryRun(client, userId, input, botId, context, undefined, { ...selection, origin: source.origin ?? 'factory', originRef: source.originRef ?? null, ...(continueImplementation ? { threadRunId: source.id } : {}), pinnedDeviceId: (checkStart?.run ?? source).agentDefinition?.pinnedDeviceId, readOnly: check || (continueImplementation && source.agentDefinition?.readOnly) }),
    checkStart ? { ...defaultFactoryDispatchAdapters, configure: { ...defaultFactoryDispatchAdapters.configure,
      review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart.selection.policyCeiling),
      verify: (client, current, id) => configureFactoryCheck(client, current, id, checkStart.selection.policyCeiling),
    } } : defaultFactoryDispatchAdapters)
  const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId, deviceRepoId }, tx)
  await assertFrozenDispatch(result.runId)
  if (continueImplementation) await tx.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [result.runId, source.id])
  if (recovery && !check) await tx.query('UPDATE agent_runs SET "retryOf"=$2,attempt=$3 WHERE id=$1', [result.runId, source.id, source.attempt + 1])
  return async () => { notifyDeviceWork(deviceId) }
}

async function dispatchCloudFactoryStage(
  pool: Pool, store: FactoryStore, tx: PoolClient, task: FactoryTask, source: Record<string, any>, _run: Record<string, any>,
  checkStart: FrozenFactoryCheck | undefined, profileChoice: ProfileChoice | undefined, inheritedPolicy: Partial<RunModel>,
  selection: Partial<RunModel>, selectStageProfile: boolean, check: boolean, continueImplementation: boolean,
  assertFrozenDispatch: FrozenDispatchAssertion,
) {
  const selectedHarness = checkStart?.run.agentDefinition.harness ?? (profileChoice?.target.kind === 'cloud' ? profileChoice.target.harness : source.harness)
  // The live computer binding is released when a source run finishes. The
  // run's own bot is the durable fallback, then the task's bot for legacy rows.
  const runtimeBotId = source.runtimeBotId ?? source.botId ?? task.botId
  const runtime = await ensureRecordedBotHarnessRuntime(tx, { userId: task.userId, workspaceId: source.workspaceId }, runtimeBotId, selectedHarness, { freshTask: true })
  if (!runtime || (checkStart && runtime.agentId !== checkStart.run.agentId)) throw new FactoryError('factoryCheckHarnessUnavailable')
  let model: Partial<RunModel> | { error: string } = selection
  if (profileChoice) {
    const target = profileChoice.target
    if (target.kind !== 'cloud') throw new FactoryError('factoryCheckHarnessUnavailable')
    const entry = target.entry.source
    const { bindAgentToConnection } = await import('@/lib/model-dispatch')
    const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
    model = { model: target.model, agentProfile: profileChoice.agentProfile,
      modelDispatch: workerModelDispatchFromTarget(target, { mode: profileChoice.selectionMode ?? 'preference', location: 'cloud', profileEffort: profileChoice.agentProfile?.effort }),
      ...(entry.kind === 'api_key' ? { apiKeyId: entry.keyId } : entry.kind === 'credits' ? {} : { subscriptionBindingId: await bindAgentToConnection(tx,
        { ownerId: task.userId, workspaceId: source.workspaceId }, runtime.agentId, target.harness, entry.connectionId, target.model) }) }
  } else if (selectStageProfile && !checkStart) model = await chooseCloudRunModel(pool, { ownerId: task.userId, workspaceId: source.workspaceId, botId: task.botId }, runtime.agentId, source.harness, undefined, source.remoteUrl ? 'task' : 'desktop')
  if ('error' in model || !('model' in model) || typeof model.model !== 'string') throw new FactoryError('factoryCheckHarnessUnavailable')
  const cloudModel = model.model
  const repoId = source.remoteUrl ? (await ensureDeviceRepository(task.userId, runtime.deviceId, source.remoteUrl, tx)).id : runtime.repoId
  const { rows: [issue] } = await tx.query('SELECT title,content FROM issues WHERE id=$1', [task.issueId])
  const actor = { userId: task.userId, workspaceId: source.workspaceId as string }
  const dispatch = createFactoryDispatch(pool, store, (client, _owner, _input, _bot, context) => queueCloudRun(pool, actor, {
    botId: runtimeBotId, issueId: task.issueId, agentId: runtime.agentId, deviceRepoId: repoId, title: issue.title, body: tiptapToText(issue.content), ...model, model: cloudModel, ...inheritedPolicy,
    withoutBot: task.botId === null, ...(continueImplementation ? { threadRunId: source.id } : {}), readOnly: check || (continueImplementation && source.agentDefinition?.readOnly), idempotencyKey: `factory:${context.attemptId}`,
    allowLocalRecovery: source.agentDefinition?.allowLocalRecovery, sourceEventId: context.sourceEventId,
    // The stage continues the source run's entry; a legacy source names the
    // Factory stage that dispatches it rather than guessing 'web'.
    origin: source.origin ?? 'factory', originRef: source.originRef ?? null,
  }, client, context), { ...defaultFactoryDispatchAdapters, configure: {
    ...defaultFactoryDispatchAdapters.configure,
    review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
    verify: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
  } })
  const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId: runtime.agentId, deviceRepoId: repoId }, tx)
  await assertFrozenDispatch(result.runId)
  if (continueImplementation) await tx.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [result.runId, source.id])
  return async () => {
    // A host workflow owns the handoff. Parking revokes the completed
    // worker's device token; its request must not perform the next stage's
    // database work under that now-revoked device authority.
    try { await factoryAutomaticRuntime.enqueue(pool, actor, typeof _run.id === 'string' ? _run.id : null, result.runId) }
    catch { await (await import('./cloud-stage-handoff')).failFactoryCloudStage(pool, actor, result.runId, 'Cloud stage handoff could not be queued') }
  }
}

async function runAutomaticFactoryDispatch(
  pool: Pool, tx: PoolClient, store: FactoryStore, prior: FactoryTask, _run: Record<string, any>, initialCheckStart?: FrozenFactoryCheck,
) {
  let task = await store.lockTask(tx, prior.userId, prior.id)
  const recheck = initialCheckStart ? null : await candidateRecheckRound(tx, task)
  // This Owner request is for new checks on the retained candidate. A real
  // failed check stays failed; only a separate repair action may replace it.
  if (recheck && task.status === 'failed') return
  if (task.status === 'failed' && ['review','verify'].includes(task.stage)) {
    const repaired = await maybeTriggerCheckRepair(tx, store, task)
    if (!repaired) return
    task = repaired
  }
  if (task.status !== 'pending' || !['execute','review','verify'].includes(task.stage)) return
  const checkStart = initialCheckStart ?? (recheck ? await candidateRecheckDispatchSource(tx, task, recheck) : undefined)
  if (recheck && checkStart) {
    await refreshRecheckSource(pool, checkStart)
    await admitRecheckSource(tx, checkStart)
  }
  const assertFrozenDispatch: FrozenDispatchAssertion = async (runId: string) => {
    if (!checkStart) return
    const { rows: [queued] } = await tx.query(`SELECT r.*,a.output->'check' AS "checkAssignment" FROM factory_attempts a
      JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1 AND a."taskId"=$2 AND r.id=$3`, [task.attemptId, task.id, runId])
    if (!queued) throw new FactoryError('factoryCheckBindingMismatch')
    assertRecoveredCheck(checkStart, queued, queued.checkAssignment)
  }
  const { source, workspaceId, check } = await loadValidatedDispatchSource(tx, task, checkStart)
  // A newly approved specification starts an executor, not a continuation of
  // the planner's role, credential, read-only grant or native session.
  const firstImplementation = !check && source.kind === 'plan'
  const selectStageProfile = check || firstImplementation
  const reviewConfig = task.stage === 'review' && !checkStart ? await withDatabaseClient(tx, () => codeReviewConfiguration(workspaceId)) : null
  const continueImplementation = !check && !firstImplementation
  // #3082: a task explicitly routed `cloud.eve_factory` dispatches every
  // later stage through the Eve adapter instead of a native harness. Its
  // provider/model was admitted and frozen on the task at intake; the
  // ordinary profile/model preference selection never applies to it, and a
  // native fallback is never substituted for a missing provider.
  if (task.route && typeof task.route === 'object' && (task.route as Record<string, unknown>).eveFactory) {
    return dispatchEveFactoryStage(pool, store, tx, task, source, checkStart, continueImplementation, assertFrozenDispatch)
  }
  // The producer still supplies the candidate/runtime admission. A host-only
  // unstarted retry keeps the failed check's exact role and credential instead
  // of choosing again from the person's now-current stage preferences.
  const inheritedPolicy = checkStart ? { policyCeiling: checkStart.selection.policyCeiling }
    : source.agentDefinition?.policyCeiling ? { policyCeiling: source.agentDefinition.policyCeiling } : {}
  const selection: Partial<RunModel> = checkStart?.selection ?? (selectStageProfile ? inheritedPolicy : threadRunModel(source.agentDefinition) ?? inheritedPolicy)
  if (check && !checkStart) {
    // The check's candidate must still belong to this task's producer.
    const { rows: [candidate] } = await tx.query(
      `SELECT c.id FROM factory_candidates c JOIN agent_runs producer ON producer.id=c."runId" AND producer."userId"=$3 AND producer."issueId"=$4
       WHERE c.id=$1 AND c."taskId"=$2`, [task.candidateId, task.id, task.userId, task.issueId])
    if (!candidate) throw new FactoryError('factoryCheckBindingMismatch')
  }
  // A stage's role is never chosen automatically (decision 2026-11-15-1630):
  // the check and a first implementation run without a custom Agent 配置.
  const profileChoice = selectStageProfile && !checkStart ? await (await import('./agent-profile')).resolveAgentProfileDispatch(pool, {
    ownerId: task.userId, workspaceId, botId: task.botId,
  }, { issueId: task.issueId, stage: task.stage, location: source.deviceKind === 'cloud' ? 'cloud' : 'local',
    defaultHarness: source.harness, cloudPurpose: source.remoteUrl ? 'task' : 'desktop',
    ...(reviewConfig?.model ? { asked: { harness: source.harness, model: reviewConfig.model } } : {}),
    ...(source.agentDefinition?.pinnedDeviceId ? { deviceId: source.agentDefinition.pinnedDeviceId } : {}),
  }, { transaction: tx }) : undefined
  if (profileChoice?.target.kind === 'none') throw new FactoryError('factoryCheckHarnessUnavailable')
  const { rows: [pending] } = await tx.query('SELECT output,position FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id])
  const recovery = pending?.output?.watchdogRecovery
  if (source.deviceKind !== 'cloud') {
    return dispatchLocalFactoryStage(pool, store, tx, task, workspaceId, source, checkStart, profileChoice, recovery, inheritedPolicy, selection, check, continueImplementation, assertFrozenDispatch)
  }
  return dispatchCloudFactoryStage(pool, store, tx, task, source, _run, checkStart, profileChoice, inheritedPolicy, selection, selectStageProfile, check, continueImplementation, assertFrozenDispatch)
}

/** The host, rather than a model tool call, queues every independent stage. */
export function automaticFactoryDispatch(pool: Pool) {
  return observeFactoryProfileDispatch((tx: PoolClient, store: FactoryStore, prior: FactoryTask, _run: Record<string, any>, initialCheckStart?: FrozenFactoryCheck) =>
    runAutomaticFactoryDispatch(pool, tx, store, prior, _run, initialCheckStart))
}
