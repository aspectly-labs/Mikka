import 'server-only'
import { runListChanged } from './live/lists'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { providerFailureSchema, type ProviderFailure } from '@mikka/protocol/provider-failure'
import { hasNativeThreadGoal, emptyRunReport, runReport, type RunCompleteRequest } from '@mikka/protocol/run'
import type { RunPolicy } from '@mikka/protocol/agent-policy'
import { withDatabaseClient } from './db'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { workerDefinitionDigest } from './agent-kit/worker-digest'
import { digest } from './agent-kit/definition'
import { executionIdentitySchema, freezeExecutionIdentity } from './execution-identity'
import type { SkippedEntry } from './model-order-plan'
import { readOrder } from './model-order'
import { resolveModelDispatch, type ModelDispatch } from './model-dispatch'
import type { ModelFallbackRecord } from './run-model-fallback-view'
import { lockFactoryCompletionTasks } from './run-completion-effects'
import { lockCliAgentPolicy, lockCliTaskScope, providerContinuationPolicy } from './agent-tool-approval/policy-store'
import { intersectRunPolicy } from './run-assignment-policy'
import { providerContinuationPrompt } from './run-retry'
import { recordCoordinatorEvent } from './coordinator-event-store'
import { runFinishedEvent } from './coordinator-events'
import { profileFixedModel } from './factory/agent-profile-definition'
import { ActionFailureError } from './action-error'
import { ComputerError } from './computer/store'
import { runChanged } from './live/panels'
import { resolveRunOrigin } from './run-origin'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectExecution, withRunProjectResources } from './project-resources/run-lease'
import {
  attemptedEntries,
  attemptKey,
  fallbackChoice,
  fallbackRecord,
  fallbackScope,
  prepareFallbackTarget,
  readSource,
  reasonLine,
  standingIdentity,
  threadHarness,
  unavailableRecord,
  type FallbackContinuation,
  type FallbackQuery,
  type FallbackRun,
  type FallbackTarget,
} from './run-provider-fallback-target'

/** Only an explicit runtime provider boundary can enter this path. Model/tool
 * text and arbitrary error summaries are deliberately not classified here. */
export function providerCompletion(run: FallbackRun, completion: RunCompleteRequest): RunCompleteRequest {
  const parsed = providerFailureSchema.safeParse(completion.report?.providerFailure)
  if (!run.stopRequestedAt && parsed.success && completion.stopReason === 'provider_failure') return completion
  // New preference-aware subscription runs use the same ordered fallback for
  // quota exhaustion. Historical runs retain their existing quota behavior.
  if (!run.stopRequestedAt && completion.stopReason === 'quota_exhausted' && run.agentDefinition?.modelDispatch && run.agentDefinition.subscription)
    return { ...completion, stopReason: 'provider_failure', report: { ...(completion.report ?? emptyRunReport()),
      providerFailure: { kind: 'balance', retryable: false, code: 'insufficient_quota' } } }
  const report = completion.report ? { ...completion.report } : undefined
  if (report) { delete report.providerFailure; delete report.providerCheckpoint }
  return { ...completion, ...(report ? { report } : {}),
    stopReason: completion.stopReason === 'provider_failure' ? run.stopRequestedAt ? 'cancelled' : 'error' : completion.stopReason }
}

/** Host-owned receipt; never accept this field from the worker's report. */
export function pendingProviderFallback(run: FallbackRun, failure: ProviderFailure): ModelFallbackRecord {
  const definition = run.agentDefinition
  const harness = definition?.harness === 'codex' ? 'codex' : 'claude_code'
  return { state: 'pending', fallback: failure.kind === 'balance' ? 'balance' : 'unavailable',
    from: { harness, model: definition?.model || 'unknown', source: definition?.apiKey ? 'api_key' : 'subscription' },
    attempted: definition?.modelDispatch?.entry ? [attemptKey(definition.modelDispatch.entry)] : [] }
}

/** Preserve the original brief/standing tools and permissions, taking only the
 * newly admitted model, credential, placement and repository receipt. */
export function providerContinuationDefinition(source: WorkerDefinitionSnapshot, admitted: WorkerDefinitionSnapshot, prompt: string, policyCeiling?: RunPolicy): WorkerDefinitionSnapshot {
  const { apiKey: _key, subscription: _subscription, executionIdentity: _identity, repositoryAdmission: _admission,
    allowLocalRecovery: _local, profileOriginRunId: _profileOrigin, taskCompute: _compute, taskMachine: _placement, ...standing } = structuredClone(source)
  const { routing: _previousRouting, serviceTier: _previousTier, effort: _previousEffort, pro: _previousPro, cyberAccessProgram: _previousCyber, ...dispatch } = source.modelDispatch!
  const definition: WorkerDefinitionSnapshot = { ...standing, harness: admitted.harness, model: admitted.model,
    modelSource: admitted.modelSource, cliModelSelection: 'explicit', promptDigest: digest(prompt),
    ...(source.agentProfile && admitted.modelDispatch?.entry ? { agentProfile: { ...structuredClone(source.agentProfile), targetEntry: structuredClone(admitted.modelDispatch.entry) } } : {}),
    ...(policyCeiling ? { policyCeiling: source.policyCeiling ? intersectRunPolicy(policyCeiling, source.policyCeiling) : policyCeiling } : {}),
    modelDispatch: { ...dispatch, mode: 'preference', entry: admitted.modelDispatch?.entry,
      ...(admitted.modelDispatch?.pro ? { pro: true as const } : {}),
      ...(admitted.modelDispatch?.cyberAccessProgram ? { cyberAccessProgram: admitted.modelDispatch.cyberAccessProgram } : {}),
      ...(admitted.modelDispatch?.effort ? { effort: admitted.modelDispatch.effort } : {}),
      ...(admitted.modelDispatch?.serviceTier ? { serviceTier: admitted.modelDispatch.serviceTier } : {}),
      ...(admitted.modelDispatch?.routing ? { routing: structuredClone(admitted.modelDispatch.routing) } : {}) },
    ...(admitted.apiKey ? { apiKey: admitted.apiKey } : {}), ...(admitted.subscription ? { subscription: admitted.subscription } : {}),
    ...(admitted.repositoryAdmission ? { repositoryAdmission: admitted.repositoryAdmission } : {}),
    ...(admitted.taskCompute ? { taskCompute: admitted.taskCompute } : {}),
    ...(admitted.taskMachine ? { taskMachine: admitted.taskMachine } : {}),
    ...(source.allowLocalRecovery && admitted.allowLocalRecovery ? { allowLocalRecovery: true } : {}) }
  definition.definitionDigest = workerDefinitionDigest(definition)
  return definition
}

/** Factory accepts changed models only with the committed host receipt and an
 * otherwise unchanged standing definition and requester/workspace identity. */
export function providerContinuationMatches(prior: FallbackRun, next: FallbackRun): boolean {
  const receipt = fallbackRecord(prior), before = prior.agentDefinition, after = next.agentDefinition
  if (prior.stopReason !== 'provider_failure' || prior.stopRequestedAt || !before || !after || before.modelDispatch?.mode !== 'preference' ||
    receipt?.state !== 'switched' || receipt.retryRunId !== next.id || receipt.nextDefinitionDigest !== after.definitionDigest ||
    next.retryOf !== prior.id || next.userId !== prior.userId || next.botId !== prior.botId || next.issueId !== prior.issueId ||
    !after.modelDispatch?.entry || !isDeepStrictEqual(receipt.to, fallbackChoice(after.modelDispatch.entry)) ||
    (before.pinnedDeviceId && before.pinnedDeviceId !== next.deviceId) || after.modelDispatch.mode !== 'preference') return false
  const first = executionIdentitySchema.safeParse(before.executionIdentity), second = executionIdentitySchema.safeParse(after.executionIdentity)
  if (!first.success || !second.success || !isDeepStrictEqual(standingIdentity(first.data), standingIdentity(second.data))) return false
  const { executionIdentity: _identity, ...actual } = after
  return isDeepStrictEqual(actual, providerContinuationDefinition(before, after, next.prompt, after.policyCeiling))
}

/** Independent Factory checks intentionally discard the failed native session
 * and continuation prompt. Only their exact current host adoption event can
 * authorize that transformation; the worker cannot supply this receipt. */
export async function providerContinuationLaunchMatches(query: FallbackQuery, prior: FallbackRun, next: FallbackRun): Promise<boolean> {
  if (await (await import('./factory/candidate-recheck')).candidateRecheckPinsRun(query, prior.userId, prior.id)) return false
  if (providerContinuationMatches(prior, next)) return true
  const definition = next.agentDefinition
  if (next.retryOf !== null || !definition || next.prompt !== prior.prompt || definition.promptDigest !== digest(prior.prompt) ||
    (next.status === 'queued' && next.sessionId !== null) || (next.sessionId && next.sessionId === prior.sessionId)) return false
  const { prompt } = providerContinuationPrompt(prior)
  if (!providerContinuationMatches(prior, { ...next, retryOf: prior.id, prompt,
    agentDefinition: { ...definition, promptDigest: digest(prompt) } })) return false
  const { factoryEventId } = await import('./factory/event-id')
  const { rowCount } = await query.query(`SELECT 1 FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage=t.stage
    JOIN factory_attempts previous ON previous."taskId"=t.id AND previous."runId"=$1 AND previous.stage=a.stage AND previous.status='failed'
    JOIN factory_events e ON e."taskId"=t.id AND e."eventId"=$4
    WHERE t."userId"=$3 AND t."issueId"=$5 AND t.status='running' AND t.stage IN ('review','verify','monitor')
      AND a."runId"=$2 AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND previous.output->>'requestEpoch'=t."sourceEventId"::text
      AND a."candidateId" IS NOT DISTINCT FROM t."candidateId" AND previous."candidateId" IS NOT DISTINCT FROM t."candidateId"
      AND e.request->>'priorRunId'=$1::text AND e.result->>'runId'=$2::text`,
    [prior.id, next.id, prior.userId, factoryEventId('provider-check-continuation', prior.id), prior.issueId])
  return Boolean(rowCount)
}

async function createProviderContinuationRun(
  pool: Pool, client: PoolClient, source: FallbackRun,
  issue: { title: string; content: Parameters<typeof import('./tiptap-text').tiptapToText>[0] }, target: FallbackTarget,
) {
  const policyCeiling = await providerContinuationPolicy(client, source.userId, source.id)
  const { routing: _previousRouting, serviceTier: _previousTier, effort: _previousEffort, pro: _previousPro, cyberAccessProgram: _previousCyber, ...dispatch } = source.agentDefinition!.modelDispatch!
  const nextEffort = source.agentDefinition!.agentProfile?.effort ? undefined : target.effort
  const modelDispatch = {
    ...dispatch, mode: 'preference' as const, entry: target.entry,
    ...(nextEffort ? { effort: nextEffort } : {}),
    ...(target.serviceTier ? { serviceTier: target.serviceTier } : {}),
    ...(target.cyberAccessProgram ? { cyberAccessProgram: target.cyberAccessProgram } : {}),
  }
  const selection = { model: target.model, modelDispatch, ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
    ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}) }
  let runId: string
  if (target.cloud && target.botId) {
    const [{ queueCloudRun }, { tiptapToText }] = await Promise.all([import('./computer/queue-run'), import('./tiptap-text')])
    const queued = await queueCloudRun(pool, { userId: source.userId, workspaceId: target.workspaceId }, {
      ...selection, botId: target.botId, issueId: source.issueId!, agentId: target.agentId, deviceRepoId: target.deviceRepoId,
      title: issue.title, body: tiptapToText(issue.content), readOnly: source.agentDefinition!.readOnly,
      withoutBot: source.botId === null, idempotencyKey: `provider:${source.id}`,
      frozenSourceRunId: source.id, allowLocalRecovery: source.agentDefinition!.allowLocalRecovery,
      sourceEventId: source.agentDefinition!.repositoryAdmission?.requestEventId,
      ...resolveRunOrigin({ sourceRun: source, defaultOrigin: source.source === 'mcp' ? 'api' : 'automation' }),
    }, client)
    runId = queued.runId
  } else {
    const queued = await (await import('./agent-runs')).queueProviderFallbackRun(client, source.userId, source, { ...selection, agentId: target.agentId, deviceRepoId: target.deviceRepoId })
    runId = queued.runId
  }
  const queued = await readSource(client, source.userId, runId)
  if (!queued?.agentDefinition) throw new ActionFailureError('runInvalid')
  const { assertRunProjectExecution } = await import('./project-resources/run-lease')
  if (queued.agentDefinition.projectExecution) assertRunProjectExecution(source, source.agentDefinition!.projectExecution, queued.agentDefinition.projectExecution)
  else if (source.agentDefinition!.projectExecution) throw new ActionFailureError('projectEnvironmentUnavailable')
  const resourceBaseBranch = source.agentDefinition!.projectExecution ? source.agentDefinition!.projectExecution.baseBranch : source.baseBranch
  if (queued.baseBranch !== resourceBaseBranch) throw new ActionFailureError('projectRepositoryDenied')
  const copied = providerContinuationPrompt(source)
  const definition = providerContinuationDefinition(source.agentDefinition!, queued.agentDefinition, copied.prompt, policyCeiling)
  const identity = await freezeExecutionIdentity(client, { ...queued, agentDefinition: definition }, undefined, source.agentDefinition!.executionIdentity?.workspaceId)
  const previous = executionIdentitySchema.parse(source.agentDefinition!.executionIdentity)
  if (!isDeepStrictEqual(standingIdentity(previous), standingIdentity(identity))) throw new ActionFailureError('executionAccountUnavailable')
  definition.executionIdentity = identity
  await client.query(`UPDATE agent_runs SET "retryOf"=$2,attempt=$3,kind=$4,"baseBranch"=$5,prompt=$6,"agentDefinition"=$7,"source"=$8,"promptTaskStart"=$9,"promptTaskLength"=$10,"updatedAt"=now() WHERE id=$1`,
    [runId, source.id, source.attempt, source.kind, source.baseBranch, copied.prompt, JSON.stringify(definition), source.source, copied.promptTaskStart, copied.promptTaskLength])
  return { runId, definitionDigest: definition.definitionDigest }
}

/** Serialize recovery after its immutable completion, with the same lock order
 * as admission/Factory. A worker replay can safely finish an interrupted handoff. */
async function settle(pool: Pool, original: FallbackRun, receipt: ModelFallbackRecord, target?: FallbackTarget): Promise<FallbackContinuation | null> {
  if (!original.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const { withProjectResourceLease } = await import('./project-resources/store')
  return withProjectResourceLease(original.userId, original.workspaceId, async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      if (target && original.issueId) {
        const task = await lockCliTaskScope(client, original.userId, original.issueId)
        for (const agentId of [...new Set([original.agentId, target.agentId].filter((id): id is string => Boolean(id)))].sort())
          await lockCliAgentPolicy(client, original.userId, agentId, original.botId, task)
      }
      if (target?.cloud) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${target.workspaceId}`])
      await lockFactoryCompletionTasks(client, original.userId, original.id)
      const { rows: [issue] } = await client.query('SELECT * FROM issues WHERE id=$1 FOR UPDATE', [original.issueId])
      const { rows: [source] } = await client.query<FallbackRun>('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [original.id, original.userId])
      if (!source || source.stopReason !== 'provider_failure' || source.status !== 'failed') { await client.query('COMMIT'); return null }
      const prior = fallbackRecord(source)
      if (prior?.state !== 'pending') {
        const next = receipt.state !== 'stopped' && prior?.retryRunId ? await readSource(client, source.userId, prior.retryRunId) : null
        await client.query('COMMIT')
        return next?.deviceId && next.status === 'queued' && !next.stopRequestedAt && await providerContinuationLaunchMatches(client, source, next)
          ? { runId: next.id, previousRunId: source.id, deviceId: next.deviceId, cloud: next.agentDefinition?.executionIdentity?.billingAccount.runtime.kind === 'e2b', workspaceId: next.agentDefinition?.executionIdentity?.workspaceId ?? '' } : null
      }
      const stopped = async () => {
        await client.query(`UPDATE agent_runs SET report=report||jsonb_build_object('modelFallback',$3::jsonb),"updatedAt"=now()
          WHERE id=$1 AND "userId"=$2`, [source.id, source.userId, JSON.stringify({ ...prior, state: 'stopped' })])
        await runListChanged(client, source.id)
        await runChanged(client, source.id)
        await client.query('COMMIT')
        return null
      }
      if (source.stopRequestedAt || !issue || ['done', 'cancelled', 'canceled'].includes(issue.status) ||
        !await (await import('./run-completion')).mayCompleteIssue(issue, source.userId)) return await stopped()
      const { rows: tasks } = await client.query(`SELECT t.status,t."sourceEventId" AS "requestEpoch",a.output->>'requestEpoch' AS epoch,t."attemptId",a.id FROM factory_attempts a
        JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2`, [source.id, source.userId])
      if (tasks.some(task => task.status !== 'running' || (task.epoch && task.requestEpoch !== task.epoch) || task.attemptId !== task.id)) return await stopped()
      if (target && await (await import('./factory/candidate-recheck')).candidateRecheckPinsRun(client, source.userId, source.id))
        throw new ActionFailureError('runInvalid')
      let continuation: FallbackContinuation | null = null
      await withDatabaseClient(client, async () => {
        if (target && source.agentDefinition && source.issueId) {
          const created = await createProviderContinuationRun(pool, client, source, issue, target)
          receipt = { ...receipt, state: 'switched', to: fallbackChoice(target.entry), retryRunId: created.runId, nextDefinitionDigest: created.definitionDigest }
          continuation = { runId: created.runId, previousRunId: source.id, deviceId: target.deviceId, cloud: target.cloud, workspaceId: target.workspaceId }
        }
        await client.query(`UPDATE agent_runs SET report=COALESCE(report,'{}'::jsonb)||jsonb_build_object('modelFallback',$3::jsonb),"updatedAt"=now() WHERE id=$1 AND "userId"=$2`, [source.id, source.userId, JSON.stringify(receipt)])
        await runListChanged(client, source.id)
        await runChanged(client, source.id)
        if (receipt.state === 'switched' && receipt.retryRunId)
          await (await import('./factory/store')).adoptProviderContinuation(client, source.userId, source.id, receipt.retryRunId)
        const event = receipt.state === 'switched' ? {
          userId: source.userId, botId: source.botId, issueId: source.issueId, runId: source.id, kind: 'run_report' as const,
          dedupeKey: `model_fallback:${source.id}`, payload: { source: 'model_fallback', fallback: receipt.fallback,
            from: receipt.from, to: receipt.to, retryRunId: receipt.retryRunId,
            text: `${receipt.from.model}：${reasonLine(receipt.fallback === 'balance' ? 'balance' : 'providerUnavailable')} → ${receipt.to!.model}` },
        } : { ...runFinishedEvent({ ...source, stopReason: 'provider_failure', report: runReport.parse(source.report) }), payload: {
          status: 'failed', stopReason: 'provider_failure', runKind: source.kind, noModel: receipt.card,
          modelFallback: { state: receipt.state, fallback: receipt.fallback, from: receipt.from, reasons: receipt.reasons },
        } }
        await recordCoordinatorEvent(drizzle(client), event)
      })
      await client.query('COMMIT')
      return continuation
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  })
}

/** The existing dispatcher retains all owner, workspace, location and device
 * constraints. Attempted entries cannot re-enter the same recovery chain. */
export async function recoverProviderFailure(pool: Pool, userId: string, runId: string): Promise<FallbackContinuation | null> {
  const source = await readSource(pool, userId, runId)
  if (!source || source.stopReason !== 'provider_failure' || source.status !== 'failed' || hasNativeThreadGoal(source.agentDefinition)) return null
  const initial = fallbackRecord(source)
  if (!initial) return null
  if (source.stopRequestedAt) return initial.state === 'pending' ? settle(pool, source, initial) : null
  if (initial.state !== 'pending' && initial.state !== 'switched') return null
  const workspaceId = source.workspaceId
  if (!workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  try {
    const { withProjectResourceLease } = await import('./project-resources/store')
    return await withProjectResourceLease(userId, workspaceId, async () => {
      if (initial.state === 'switched') {
        const next = initial.retryRunId ? await readSource(pool, userId, initial.retryRunId) : null
        if (!next?.deviceId || next.workspaceId !== workspaceId || next.stopRequestedAt || next.status !== 'queued' ||
          !await providerContinuationLaunchMatches(pool, source, next)) return null
        await assertRunProjectResources(pool, next)
        return { runId: next.id, previousRunId: source.id, deviceId: next.deviceId,
          cloud: next.agentDefinition?.executionIdentity?.billingAccount.runtime.kind === 'e2b', workspaceId }
      }
      await assertRunProjectResources(pool, source)
      return recoverAuthorizedProviderFailure(pool, source, initial)
    })
  } catch (error) {
    if (!isProjectExecutionRefusal(error)) throw error
    if (initial.state === 'switched') return null
    return settle(pool, source, { ...initial, state: 'stopped', reasons: [{ choice: initial.from, reason: error.code }] })
  }
}

async function recoverAuthorizedProviderFailure(pool: Pool, source: FallbackRun, initial: ModelFallbackRecord): Promise<FallbackContinuation | null> {
  const userId = source.userId
  const scope = await fallbackScope(pool, source), stored = await readOrder(pool, scope), harness = threadHarness(source)
  const attempted = await attemptedEntries(pool, source, stored.entries.filter(entry => entry.harness === harness))
  if (await (await import('./factory/candidate-recheck')).candidateRecheckPinsRun(pool, userId, source.id))
    return settle(pool, source, await unavailableRecord(pool, scope, source, attempted, pendingProviderFallback, [], true))
  if (source.agentDefinition?.modelDispatch?.mode !== 'preference' || source.questionContinuation || profileFixedModel(source.agentDefinition?.agentProfile) !== undefined)
    return settle(pool, source, await unavailableRecord(pool, scope, source, attempted, pendingProviderFallback))
  const { rows: [origin] } = await pool.query<{ kind: string; repoPath: string | null; remoteUrl: string | null }>(`SELECT d.kind,repo."repoPath",repo."remoteUrl" FROM devices d
    LEFT JOIN device_repos repo ON repo.id=$3 AND repo."userId"=$2 WHERE d.id=$1 AND d."ownerId"=$2`, [source.deviceId, source.userId, source.deviceRepoId])
  if (!origin) return settle(pool, source, await unavailableRecord(pool, scope, source, attempted, pendingProviderFallback))
  const location = origin.kind === 'cloud' && !source.agentDefinition.allowLocalRecovery ? 'cloud' : source.agentDefinition.modelDispatch.location
  const monitor = (await pool.query(`SELECT 1 FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
    WHERE t."userId"=$1 AND a."runId"=$2 AND t.stage='monitor'`, [userId, source.id])).rowCount !== 0
  const checkpointUnavailable = source.report?.providerCheckpoint === 'unavailable'
  const skipped: SkippedEntry[] = []
  for (let index = 0; index <= stored.entries.length; index++) {
    const selected: ModelDispatch = await resolveModelDispatch(pool, scope, null, location, source.agentDefinition.pinnedDeviceId ?? ((monitor || checkpointUnavailable) && origin.kind === 'local' ? source.deviceId ?? undefined : undefined),
      { excludeEntryKeys: [...attempted].map(key => decodeURIComponent(key)), cloudPurpose: origin.remoteUrl ? 'task' : 'desktop', harness })
    if (selected.kind === 'none') return settle(pool, source, await unavailableRecord(pool, scope, source, attempted, pendingProviderFallback, [...skipped, ...selected.skipped ?? []]))
    attempted.add(attemptKey(selected.entry))
    const skip = (reason: 'missing' | 'noDevice' = 'noDevice') => { skipped.push({ entry: selected.entry, block: { usable: false, reason } }) }
    try {
      await withRunProjectExecution({ userId, botId: source.botId, workspaceId: source.workspaceId!, issueId: source.issueId!,
        repositoryKey: origin.remoteUrl ? origin.repoPath : null, baseBranch: source.baseBranch,
        runtime: selected.kind === 'device' ? 'local' : 'cloud', harness: selected.entry.harness }, source.agentDefinition.projectExecution, async () => undefined)
    } catch (error) {
      if (!isProjectExecutionRefusal(error)) throw error
      skip(); continue
    }
    try {
      const target = await prepareFallbackTarget(pool, scope, source, origin, selected, checkpointUnavailable)
      if (target && (!monitor || (target.deviceId === source.deviceId && target.deviceRepoId === source.deviceRepoId)))
        return await settle(pool, source, { ...initial, attempted: [...attempted] }, target)
    } catch (error) {
      if (error instanceof ActionFailureError && ['executionAccountUnavailable', 'executionModelUnknown', 'agentNoDevice', 'agentHarnessMissing'].includes(error.code)) {
        skip(error.code.startsWith('execution') ? 'missing' : 'noDevice'); continue
      }
      if (error instanceof ComputerError && [403, 404, 409].includes(error.status)) { skip(); continue }
      throw error
    }
    skip()
  }
  return settle(pool, source, await unavailableRecord(pool, scope, source, attempted, pendingProviderFallback, skipped))
}

/** Commit the handoff before acknowledging the completed worker. Parking the
 * previous VM revokes its device token, so only the durable host workflow may
 * do the next run's database work and retry a retained-machine wake. */
export async function launchProviderContinuation(userId: string, continuation: FallbackContinuation | null) {
  if (!continuation) return
  const { pool } = await import('./db')
  const source = await readSource(pool, userId, continuation.previousRunId)
  const next = await readSource(pool, userId, continuation.runId)
  if (!source || !next || next.workspaceId !== continuation.workspaceId || next.status !== 'queued' || next.stopRequestedAt ||
    next.deviceId !== continuation.deviceId || !await providerContinuationLaunchMatches(pool, source, next)) return
  try {
    await withRunProjectResources(pool, next, async () => {
      if (continuation.cloud) {
        const [{ start }, { factoryCloudStageHandoff }] = await Promise.all([import('workflow/api'), import('@/workflows/factory-stage/workflow')])
        await start(factoryCloudStageHandoff, [{ userId, workspaceId: continuation.workspaceId }, continuation.previousRunId, continuation.runId, true])
      }
      else (await import('./device-gateway-notify')).notifyDeviceWork(continuation.deviceId)
    })
  } catch (error) {
    if (!isProjectExecutionRefusal(error)) throw error
  }
}
