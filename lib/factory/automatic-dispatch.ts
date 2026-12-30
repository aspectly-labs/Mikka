import 'server-only'
import { sql } from 'drizzle-orm'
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
import { assertRecoveredCheck } from './check-start-recovery'
import { withDatabaseClient } from '@/lib/db'
import { agentRuns, deviceRepos, devices, factoryAttempts, factoryCandidates, threads } from '../db/schema'
import { pgStatement } from '../tenant-data/pg-statement'
import { runOriginEntrySchema } from '../run-origin'
import { executionRouteForRun } from './execution-route'
import { codeReviewConfiguration } from '@/lib/code-review/settings-storage'
import type { PausedPlanner } from './approved-spec-handoff'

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

/** The host, rather than a model tool call, queues every independent stage. */
async function assignedImplementer(tx: PoolClient, scope: {
  ownerId: string; workspaceId: string; botId: string; issueId: string | null
},sourceEventId: string | null) {
  const { readBotTaskRequest } = await import('../tenant-data/bot-ownership')
  const { agentProfileReferenceSchema } = await import('./agent-profile-reference')
  const prefs = await (await import('../bot-settings-store')).readOwnedBotSettings(tx,scope,scope.botId)
  const event = sourceEventId ? await readBotTaskRequest(tx,scope,sourceEventId) : undefined
  const explicit = event?.activeBot && !event.system && (!event.issueId || event.issueId===scope.issueId)
    ? event.payload.profileId : undefined
  const profileId = explicit == null ? prefs?.defaultProfileId ?? undefined : agentProfileReferenceSchema.parse(explicit)
  return { profileId, defaultAgent:prefs?.defaultAgent }
}

export function automaticFactoryDispatch(pool: Pool) {
  return observeFactoryProfileDispatch(async (tx, store, task, _run, checkStart) => {
    if (task.status === 'failed' && task.stage === 'review') {
      const { rows: [attempt] } = await tx.query('SELECT output FROM factory_attempts WHERE id=$1', [task.attemptId])
      if (attempt?.output?.completion?.trustedFailureProvenance === true) {
        try { await checkFactoryRepairBudget(tx, task) }
        catch (error) {
          if (!(error instanceof FactoryError) || error.code !== 'factoryRecoveryBudgetExceeded') throw error
          await tx.query(`UPDATE factory_attempts SET output=output || '{"reasonCode":"repair_budget_exhausted"}'::jsonb WHERE id=$1`, [task.attemptId])
          return
        }
        task = (await store.apply(task.userId, factoryBinding(task), (await import('./event-id')).factoryEventId('check-repair', task.attemptId), { action: 'repair', reason: task.reason.slice(0,4000) }, tx)).task
      }
    }
    if (task.status !== 'pending' || (task.stage !== 'execute' && task.stage !== 'review')) return
    const assertFrozenDispatch = async (runId: string) => {
      if (!checkStart) return
      const { rows: [queued] } = await tx.query(`SELECT r.*,a.output->'check' AS "checkAssignment" FROM factory_attempts a
        JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1 AND a."taskId"=$2 AND r.id=$3`, [task.attemptId, task.id, runId])
      if (!queued) throw new FactoryError('factoryCheckBindingMismatch')
      assertRecoveredCheck(checkStart, queued, queued.checkAssignment)
    }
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
    if (!source || !workspaceId || source.workspaceId !== workspaceId || source.userId !== task.userId || source.issueId !== task.issueId ||
      // A completed source may have released its live cloud binding. The
      // persisted run/task tenant remains authoritative; only a binding that
      // still exists can contradict it.
      (source.deviceKind === 'cloud' && source.runtimeWorkspaceId != null && source.runtimeWorkspaceId !== workspaceId)) throw new FactoryError('factoryRunMismatch')
    const check = task.stage !== 'execute'
    // A newly approved specification starts an executor, not a continuation of
    // the planner's role, credential, read-only grant or native session.
    const firstImplementation = !check && source.kind === 'plan'
    const selectStageProfile = check || firstImplementation
    const previousRunId = selectStageProfile ? undefined : source.id
    // This task's producer owns the thread, including a fork of the same
    // issue. A fresh Worker inherits its binding without inheriting its SID.
    const relation = (checkStart?.run ?? source).threadRelation
    const repositoryThread = selectStageProfile ? {
      threadId: source.sourceThreadId, environmentId: source.sourceEnvironmentId,
      threadRelation: relation === 'fork' || relation === 'side' ? relation : null,
    } : undefined
    if (checkStart && (!check || checkStart.taskId !== task.id || checkStart.candidateId !== task.candidateId ||
        checkStart.sourceEventId !== task.sourceEventId || checkStart.attemptId === task.attemptId ||
        checkStart.run.deviceKind !== source.deviceKind || checkStart.run.agentDefinition.executionIdentity.workspaceId !== workspaceId))
      throw new FactoryError('factoryCheckBindingMismatch')
    // Task-wide provider overrides cannot grant execution for a later role.
    if (task.route && typeof task.route === 'object' && 'eveFactory' in task.route)
      throw new FactoryError('eveFactoryRouteMismatch')
    const harness = source.agentDefinition?.harness
    executionRouteForRun({ deviceKind: source.deviceKind, harness })
    const sourceEntry = runOriginEntrySchema.safeParse({ origin: source.origin, originRef: source.originRef })
    if (!sourceEntry.success) throw new FactoryError('factoryRunMismatch')
    const { origin, originRef } = sourceEntry.data
    // A completed cloud run can release its binding while retaining its own Bot.
    const runtimeBotId = source.runtimeBotId ?? source.botId
    if (source.deviceKind === 'cloud' && !runtimeBotId) throw new FactoryError('factoryRunMismatch')
    // The producer still supplies the candidate/runtime admission. A host-only
    // unstarted retry keeps the failed check's exact role and credential instead
    // of choosing again from the person's now-current stage preferences.
    const inheritedPolicy = checkStart ? { policyCeiling: checkStart.selection.policyCeiling }
      : source.agentDefinition?.policyCeiling ? { policyCeiling: source.agentDefinition.policyCeiling } : {}
    let selection: Partial<RunModel> = checkStart?.selection ?? (selectStageProfile ? inheritedPolicy : threadRunModel(source.agentDefinition) ?? inheritedPolicy)
    if (check && !source.producedCandidate) throw new FactoryError('factoryCheckBindingMismatch')
    // Planning never lends its identity to the implementer. A newly
    // approved stage uses the assigned Worker's current execution settings.
    const implementer = firstImplementation && task.botId ? await assignedImplementer(tx, {
      ownerId: task.userId, workspaceId, botId: task.botId, issueId:task.issueId,
    },task.sourceEventId) : null
    const reviewConfig = check && !checkStart ? await withDatabaseClient(tx, () => codeReviewConfiguration(workspaceId)) : null
    const profileChoice = selectStageProfile && !checkStart ? await (await import('./agent-profile')).resolveAgentProfileDispatch(pool, {
      ownerId: task.userId, workspaceId, botId: task.botId,
    }, { issueId: task.issueId, stage: task.stage, location: source.deviceKind === 'cloud' ? 'cloud' : 'local',
      profileId:implementer?.profileId,
      defaultHarness:implementer?.defaultAgent??harness, withoutCloud:source.deviceKind!=='cloud', cloudPurpose: source.remoteUrl ? 'task' : 'desktop',
      ...(reviewConfig?.model ? { asked: { harness, model: reviewConfig.model } } : {}),
      ...(source.deviceKind!=='cloud' ? {deviceId:source.agentDefinition?.pinnedDeviceId??source.deviceId} : {}),
    }, { transaction: tx }) : undefined
    if (profileChoice?.target.kind === 'none') throw new FactoryError('factoryCheckHarnessUnavailable')
    const { rows: [pending] } = await tx.query('SELECT output,position FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id])
    const recovery = pending?.output?.watchdogRecovery
    let agentId = checkStart?.run.agentId ?? source.agentId, deviceId = checkStart?.run.deviceId ?? source.deviceId, deviceRepoId = checkStart?.run.deviceRepoId ?? source.deviceRepoId
    if (recovery && !check && source.deviceKind !== 'cloud') {
      if (recovery.requestEpoch !== task.sourceEventId || recovery.previousRunId !== source.id || !source.remoteUrl)
        throw new FactoryError('factoryRecoveryExecutorUnavailable')
      // Only devices whose session is open (lib/device-session.ts).
      const { rows: candidates } = await tx.query(`SELECT a.id,d.id AS "deviceId",a.harness FROM agents a JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=a."userId"
        WHERE a."userId"=$1 AND d.enabled=true AND d.kind='local' AND d.id<>$2 AND a.harness=$3
          AND d."protocolVersion">=$4 AND ${deviceSessionOpenSql('d')}
        ORDER BY (d."deviceType"='server') DESC,d."sessionOpenedAt" DESC NULLS LAST,a.id LIMIT 5`,
      [task.userId, source.deviceId, harness, DAEMON_PROTOCOL_VERSION])
      const targets = candidates
      let selected = false
      const profile = source.agentDefinition?.agentProfile
      const exactEntry = profile && profileFixedModel(profile) ? profile.targetEntry
        : source.agentDefinition?.modelDispatch?.mode === 'picked' ? source.agentDefinition.modelDispatch.entry : undefined
      for (const target of targets) {
        const model = await chooseLocalRunModel(pool, { ownerId: task.userId, workspaceId, botId: task.botId }, target, source.agentDefinition?.model, exactEntry)
        if ('error' in model) continue
        agentId = target.id
        deviceId = target.deviceId
        deviceRepoId = (await ensureDeviceRepository(task.userId, target.deviceId, source.remoteUrl, tx)).id
        // Retain the frozen role and selection policy, but record B's actual
        // authorized source. The queue verifies the current watchdog receipt.
        const modelDispatch = model.modelDispatch?.entry ? { ...model.modelDispatch, entry: model.modelDispatch.entry,
          mode: source.agentDefinition?.modelDispatch?.mode ?? 'preference' as const } : undefined
        if (profile && !modelDispatch) throw new FactoryError('factoryRecoveryExecutorUnavailable')
        const agentProfile = profile && modelDispatch ? profile.source === 'default'
          ? (await import('./agent-profile')).builtinAgentProfileSelection({ ownerId: task.userId, workspaceId }, modelDispatch.entry)
          : { ...structuredClone(profile), targetEntry: structuredClone(modelDispatch.entry) } : undefined
        selection = { ...model, modelDispatch, ...(agentProfile ? { agentProfile } : {}), ...inheritedPolicy }
        selected = true
        break
      }
      if (!selected) throw new FactoryError('factoryRecoveryExecutorUnavailable')
    }
    if (source.deviceKind !== 'cloud') {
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
      const dispatch = createFactoryDispatch(pool, store, (client, userId, input, botId, context) => queueFactoryRun(client, userId, input, botId, { ...context, repositoryThread }, undefined, { ...selection, origin, originRef, threadRunId: previousRunId, pinnedDeviceId: (checkStart?.run ?? source).agentDefinition?.pinnedDeviceId, readOnly: check || (previousRunId !== undefined && source.agentDefinition?.readOnly) }),
        checkStart ? { ...defaultFactoryDispatchAdapters, configure: { ...defaultFactoryDispatchAdapters.configure,
          review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart.selection.policyCeiling),
        } } : { ...defaultFactoryDispatchAdapters, previousRunId })
      const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId, deviceRepoId }, tx)
      await assertFrozenDispatch(result.runId)
      if (recovery && !check) await tx.query('UPDATE agent_runs SET "retryOf"=$2,attempt=$3 WHERE id=$1', [result.runId, source.id, source.attempt + 1])
      return async () => { notifyDeviceWork(deviceId) }
    }
    const selectedHarness = checkStart?.run.agentDefinition.harness ?? (profileChoice?.target.kind === 'cloud' ? profileChoice.target.harness : harness)
    const actor = { userId: task.userId, workspaceId }
    const runtime = await ensureRecordedBotHarnessRuntime(tx, actor, runtimeBotId, selectedHarness, { freshTask: true })
    if (!runtime || (checkStart && runtime.agentId !== checkStart.run.agentId)) throw new FactoryError('factoryCheckHarnessUnavailable')
    let model: Partial<RunModel> | { error: string } = selection
    if (profileChoice) {
      const target = profileChoice.target
      if (target.kind !== 'cloud') throw new FactoryError('factoryCheckHarnessUnavailable')
      const entry = target.entry.source
      const { bindAgentToConnection } = await import('@/lib/model-dispatch')
      const { workerModelDispatchFromTarget } = await import('@/lib/agent-kit/worker')
      model = { model: target.model, agentProfile: profileChoice.agentProfile,
        modelDispatch: workerModelDispatchFromTarget(target, { mode: profileChoice.selectionMode ?? 'preference', location: 'cloud' }),
        ...(entry.kind === 'api_key' ? { apiKeyId: entry.keyId } : entry.kind === 'credits' ? {} : { subscriptionBindingId: await bindAgentToConnection(tx,
          { ownerId: task.userId, workspaceId }, runtime.agentId, target.harness, entry.connectionId, target.model) }) }
    } else if (selectStageProfile && !checkStart) model = await chooseCloudRunModel(pool, { ownerId: task.userId, workspaceId, botId: task.botId }, runtime.agentId, harness, undefined, source.remoteUrl ? 'task' : 'desktop')
    if ('error' in model || !('model' in model) || typeof model.model !== 'string') throw new FactoryError('factoryCheckHarnessUnavailable')
    const cloudModel = model.model
    const repoId = source.remoteUrl ? (await ensureDeviceRepository(task.userId, runtime.deviceId, source.remoteUrl, tx)).id : runtime.repoId
    const { rows: [issue] } = await tx.query('SELECT title,content FROM issues WHERE id=$1', [task.issueId])
    const dispatch = createFactoryDispatch(pool, store, (client, _owner, _input, _bot, context) => queueCloudRun(pool, actor, {
      botId: runtimeBotId, issueId: task.issueId, agentId: runtime.agentId, deviceRepoId: repoId, title: issue.title, body: tiptapToText(issue.content), ...model, model: cloudModel, ...inheritedPolicy,
      withoutBot: task.botId === null, threadRunId: previousRunId, readOnly: check || (previousRunId !== undefined && source.agentDefinition?.readOnly), idempotencyKey: `factory:${context.attemptId}`,
      allowLocalRecovery: source.agentDefinition?.allowLocalRecovery, sourceEventId: context.sourceEventId,
      origin, originRef,
    }, client, { ...context, repositoryThread }), { ...defaultFactoryDispatchAdapters, previousRunId, configure: {
      ...defaultFactoryDispatchAdapters.configure,
      review: (client, current, id) => configureFactoryCheck(client, current, id, checkStart?.selection.policyCeiling),
    } })
    const result = await dispatch(task.userId, { binding: factoryBinding(task), agentId: runtime.agentId, deviceRepoId: repoId }, tx)
    await assertFrozenDispatch(result.runId)
    return async () => {
      // A host workflow owns the handoff. Parking revokes the completed
      // worker's device token; its request must not perform the next stage's
      // database work under that now-revoked device authority.
      try { await factoryAutomaticRuntime.enqueue(pool, actor, typeof _run.id === 'string' ? _run.id : null, result.runId) }
      catch { await (await import('./cloud-stage-handoff')).failFactoryCloudStage(pool, actor, result.runId, 'Cloud stage handoff could not be queued') }
    }
  })
}
