import 'server-only'
import { runListChanged } from './live/lists'
import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { providerFailureSchema, type ProviderFailure } from '@mikka/protocol/provider-failure'
import { hasNativeThreadGoal, emptyRunReport, runReport, type RunCompleteRequest } from '@mikka/protocol/run'
import type { agentRuns } from './db/schema'
import { withDatabaseClient } from './db'
import { withPoolTransaction } from './db/pool-transaction'
import { providerContinuationDefinition, workerModelDispatchFromTarget } from './agent-kit/worker'
import { digest } from './agent-kit/definition'
import { executionIdentitySchema, freezeExecutionIdentity, type ExecutionIdentity } from './execution-identity'
import { entryKey, type OrderEntry, type SkippedEntry } from './model-order-plan'
import { credentialStates, orderCandidates, readOrder } from './model-order'
import { bindAgentToConnection, modelUnavailableCard, resolveModelDispatch, type ModelDispatch } from './model-dispatch'
import { modelFallbackRecordSchema, type ModelFallbackChoice, type ModelFallbackRecord } from './run-model-fallback-view'
import { lockFactoryCompletionTasks } from './run-completion-effects'
import { lockCliAgentPolicy, lockCliTaskScope, providerContinuationPolicy } from './agent-tool-approval/policy-store'
import { providerContinuationPrompt } from './run-retry'
import { recordCoordinatorEvent } from './coordinator-event-store'
import { runFinishedEvent } from './coordinator-events'
import { defaultAgentCopy } from './agent-copy'
import { profileFixedModel, profileHarness } from './factory/agent-profile-definition'
import { ActionFailureError } from './action-error'
import { ComputerError } from './computer/store'
import { runChanged } from './live/panels'
import { resolveRunOrigin } from './run-origin'
import { assertRunProjectResources, isProjectExecutionRefusal, withRunProjectExecution, withRunProjectResources } from './project-resources/run-lease'

type Run = typeof agentRuns.$inferSelect
type Query = Pick<Pool | PoolClient, 'query'>
type Scope = { ownerId: string; workspaceId: string; botId: string | null }
type Continuation = { runId: string; previousRunId: string; deviceId: string; cloud: boolean; workspaceId: string }
// JSONB cannot store NUL separators used by the in-memory dispatch key.
const attemptKey = (entry: OrderEntry) => encodeURIComponent(entryKey(entry))
const choice = (entry: OrderEntry): ModelFallbackChoice => ({ harness: entry.harness, model: entry.model, source: entry.source.kind })
/** A thread keeps one Agent for life (decision 2026-11-17-1800): its Profile's,
 * else its dispatch entry's, else the run's own. A retry never takes the other. */
const threadHarness = (run: Run): OrderEntry['harness'] => profileHarness(run.agentDefinition?.agentProfile)
  ?? run.agentDefinition?.modelDispatch?.entry?.harness ?? (run.agentDefinition?.harness === 'codex' ? 'codex' : 'claude_code')
const record = (run: { report: unknown }) =>
  modelFallbackRecordSchema.safeParse((run.report as Record<string, unknown> | null)?.modelFallback).data

/** Only an explicit runtime provider boundary can enter this path. Model/tool
 * text and arbitrary error summaries are deliberately not classified here. */
export function providerCompletion(run: Run, completion: RunCompleteRequest): RunCompleteRequest {
  const parsed = providerFailureSchema.safeParse(completion.report?.providerFailure)
  if (!run.stopRequestedAt && parsed.success && completion.stopReason === 'provider_failure') return completion
  // New preference-aware subscription runs use the same ordered fallback for
  // quota exhaustion. Historical runs retain their existing quota behavior.
  if (run.issueId && !run.stopRequestedAt && completion.stopReason === 'quota_exhausted' && run.agentDefinition?.modelDispatch && run.agentDefinition.subscription)
    return { ...completion, stopReason: 'provider_failure', report: { ...(completion.report ?? emptyRunReport()),
      providerFailure: { kind: 'balance', retryable: false, code: 'insufficient_quota' } } }
  const report = completion.report ? { ...completion.report } : undefined
  if (report) { delete report.providerFailure; delete report.providerCheckpoint }
  return { ...completion, ...(report ? { report } : {}),
    stopReason: completion.stopReason === 'provider_failure' ? run.stopRequestedAt ? 'cancelled' : 'error' : completion.stopReason }
}

/** Host-owned receipt; never accept this field from the worker's report. */
export function pendingProviderFallback(run: Run, failure: ProviderFailure): ModelFallbackRecord {
  const definition = run.agentDefinition
  const harness = definition?.harness === 'codex' ? 'codex' : 'claude_code'
  return { state: 'pending', fallback: failure.kind === 'balance' ? 'balance' : 'unavailable',
    from: { harness, model: definition?.model || 'unknown', source: definition?.apiKey ? 'api_key' : 'subscription' },
    attempted: definition?.modelDispatch?.entry ? [attemptKey(definition.modelDispatch.entry)] : [] }
}

const standingIdentity = (identity: ExecutionIdentity) => ({ requester: identity.requester, botId: identity.botId, botOwner: identity.botOwner,
  executionPrincipal: identity.executionPrincipal, workspaceId: identity.workspaceId, outputOwner: identity.outputOwner,
  personalResourcePolicy: identity.personalResourcePolicy, mcp: identity.resourceBindings.filter(binding => binding.kind === 'mcp') })

/** Factory accepts changed models only with the committed host receipt and an
 * otherwise unchanged standing definition and requester/workspace identity. */
export function providerContinuationMatches(prior: Run, next: Run): boolean {
  const receipt = record(prior), before = prior.agentDefinition, after = next.agentDefinition
  if (prior.stopReason !== 'provider_failure' || prior.stopRequestedAt || !before || !after || before.modelDispatch?.mode !== 'preference' ||
    receipt?.state !== 'switched' || receipt.retryRunId !== next.id || receipt.nextDefinitionDigest !== after.definitionDigest ||
    next.retryOf !== prior.id || next.userId !== prior.userId || next.botId !== prior.botId || next.issueId !== prior.issueId ||
    !after.modelDispatch?.entry || !isDeepStrictEqual(receipt.to, choice(after.modelDispatch.entry)) ||
    (before.pinnedDeviceId && before.pinnedDeviceId !== next.deviceId) || after.modelDispatch.mode !== 'preference') return false
  const first = executionIdentitySchema.safeParse(before.executionIdentity), second = executionIdentitySchema.safeParse(after.executionIdentity)
  if (!first.success || !second.success || !isDeepStrictEqual(standingIdentity(first.data), standingIdentity(second.data))) return false
  const { executionIdentity: _identity, ...actual } = after
  return isDeepStrictEqual(actual, providerContinuationDefinition(before, after, next.prompt, after.policyCeiling))
}

/** Independent Factory checks intentionally discard the failed native session
 * and continuation prompt. Only their exact current host adoption event can
 * authorize that transformation; the worker cannot supply this receipt. */
export async function providerContinuationLaunchMatches(query: Query, prior: Run, next: Run): Promise<boolean> {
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

async function readSource(query: Query, userId: string, runId: string) {
  return (await query.query<Run>('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2', [runId, userId])).rows[0]
}

async function fallbackScope(query: Query, run: Run): Promise<Scope> {
  const { rows: [scope] } = await query.query<{ workspaceId: string; botId: string | null }>(`SELECT COALESCE(
      $3::text, b."workspaceId"::text, cb."workspaceId"::text) AS "workspaceId",COALESCE(r."botId",cb."botId") AS "botId"
    FROM agent_runs r LEFT JOIN bots b ON b.id=r."botId" LEFT JOIN computer_run_bindings cb ON cb."runId"=r.id AND cb."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2`, [run.id, run.userId, run.agentDefinition?.executionIdentity?.workspaceId ?? null])
  return { ownerId: run.userId, workspaceId: scope?.workspaceId ?? await (await import('./execution-settings')).executionWorkspace(run.userId, run.botId), botId: scope?.botId ?? run.botId }
}

async function attemptedEntries(query: Query, run: Run, entries: OrderEntry[]): Promise<Set<string>> {
  // A bounded recursive chain is owner/task scoped and contains only earlier
  // provider continuations; old tasks cannot exhaust this task's order.
  const { rows } = await query.query<{ report: unknown; entry: OrderEntry | null }>(`WITH RECURSIVE chain AS (
    SELECT r.id,r."retryOf",r.report,r."agentDefinition",0 AS depth FROM agent_runs r WHERE r.id=$1 AND r."userId"=$2
    UNION ALL SELECT p.id,p."retryOf",p.report,p."agentDefinition",c.depth+1 FROM chain c JOIN agent_runs p ON p.id=c."retryOf"
      WHERE p."userId"=$2 AND p."issueId" IS NOT DISTINCT FROM $3::uuid AND p."botId" IS NOT DISTINCT FROM $4::uuid
        AND p."stopReason"='provider_failure' AND c.depth<128)
    SELECT report,"agentDefinition"->'modelDispatch'->'entry' AS entry FROM chain`, [run.id, run.userId, run.issueId, run.botId])
  const attempted = new Set<string>()
  for (const row of rows) {
    for (const key of record(row)?.attempted ?? []) attempted.add(key)
    if (row.entry) attempted.add(attemptKey(row.entry))
  }
  const current = run.agentDefinition?.modelDispatch?.entry
  const index = current ? entries.findIndex(entry => attemptKey(entry) === attemptKey(current)) : -1
  // A run frozen by the retired difficulty routing may have started later in
  // the preference list. Earlier, stronger entries have not been attempted.
  if (!run.agentDefinition?.modelDispatch?.routing)
    for (const entry of entries.slice(0, index + 1)) attempted.add(attemptKey(entry))
  return attempted
}

function reasonLine(reason: string): string {
  const copy = defaultAgentCopy
  return ({ balance: copy.needsModelBalance, providerUnavailable: copy.needsModelProviderUnavailable,
    keyRefused: copy.needsModelKeyRefused, expired: copy.needsModelKeyRefused, alreadyTried: copy.needsModelAlreadyTried,
    checking: copy.needsModelChecking, noDevice: copy.needsModelNoDevice, cloudNotConfigured: copy.needsModelCloud,
    cloudModelsUnknown: copy.needsModelCloudModelsUnknown, cloudModelNotReported: copy.needsModelCloudModelNotReported,
  } as Record<string, string>)[reason] ?? copy.needsModelUnavailable
}

function unavailableRecord(
  receipt: ModelFallbackRecord, state: 'picked' | 'blocked', reasons: NonNullable<ModelFallbackRecord['reasons']>,
): ModelFallbackRecord {
  const card = modelUnavailableCard('unavailable')
  card.description = [state === 'picked' ? defaultAgentCopy.needsModelPinned : card.description,
    ...reasons.map(item => `${item.choice.harness === 'codex' ? 'Codex' : 'Claude Code'} · ${item.choice.model}：${reasonLine(item.reason)}`)].join('\n')
  return { ...receipt, state, card, reasons }
}

type FallbackTarget = NonNullable<Awaited<ReturnType<typeof prepareFallbackTarget>>>

async function createProviderContinuationRun(
  pool: Pool, client: PoolClient, source: Run,
  issue: { title: string; content: Parameters<typeof import('./tiptap-text').tiptapToText>[0] }, target: FallbackTarget,
) {
  const policyCeiling = await providerContinuationPolicy(client, source.userId, source.id)
  const { location, followed } = source.agentDefinition!.modelDispatch!
  const modelDispatch = workerModelDispatchFromTarget(target, {
    mode: 'preference', location, followed, profileEffort: source.agentDefinition!.agentProfile?.effort,
  })
  const selection = { model: target.model, modelDispatch, ...(target.subscriptionBindingId ? { subscriptionBindingId: target.subscriptionBindingId } : {}),
    ...(target.entry.source.kind === 'api_key' ? { apiKeyId: target.entry.source.keyId } : {}) }
  let runId: string
  if (target.kind === 'cloud' && target.botId) {
    const [{ queueCloudRun }, { tiptapToText }] = await Promise.all([import('./computer/queue-run'), import('./tiptap-text')])
    const queued = await queueCloudRun(pool, { userId: source.userId, workspaceId: target.workspaceId }, {
      ...selection, botId: target.botId, issueId: source.issueId!, agentId: target.agentId, deviceRepoId: target.deviceRepoId,
      title: issue.title, body: tiptapToText(issue.content), readOnly: source.agentDefinition!.readOnly,
      withoutBot: source.botId === null, idempotencyKey: `provider:${source.id}`,
      frozenSourceRunId: source.id, allowLocalRecovery: source.agentDefinition!.allowLocalRecovery,
      sourceEventId: source.agentDefinition!.repositoryAdmission?.requestEventId,
      // The fallback continues the failed source's entry; a legacy run
      // is recorded as the host's automatic recovery, never guessed as web.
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
  // Admission checks the frozen Project target. Independent Factory
  // checks execute a candidate SHA instead; restore that exact checkout
  // below before this transaction publishes the continuation.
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
async function settle(pool: Pool, original: Run, receipt: ModelFallbackRecord, target?: FallbackTarget): Promise<Continuation | null> {
  if (!original.workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const { withProjectResourceLease } = await import('./project-resources/store')
  return withProjectResourceLease(original.userId, original.workspaceId, async () => {
    const result = await withPoolTransaction(pool, async client => {
      if (target && original.issueId) {
        const task = await lockCliTaskScope(client, original.userId, original.issueId)
        for (const agentId of [...new Set([original.agentId, target.agentId].filter((id): id is string => Boolean(id)))].sort())
          await lockCliAgentPolicy(client, original.userId, agentId, original.botId, task)
      }
      if (target?.kind === 'cloud') await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${target.workspaceId}`])
      await lockFactoryCompletionTasks(client, original.userId, original.id)
      const { rows: [issue] } = await client.query('SELECT * FROM issues WHERE id=$1 FOR UPDATE', [original.issueId])
      const { rows: [source] } = await client.query<Run>('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 FOR UPDATE', [original.id, original.userId])
      if (!source || source.stopReason !== 'provider_failure' || source.status !== 'failed') return null
      const prior = record(source)
      // Recheck a winning handoff after releasing the run lock, still under the
      // workspace lease. A refusal never grants a concurrent launch.
      if (prior?.state !== 'pending')
        return prior?.state === 'switched' && receipt.state !== 'stopped' ? { source, prior } : null
      let retired = Boolean(source.stopRequestedAt || !issue || ['done', 'cancelled', 'canceled'].includes(issue.status) ||
        !await (await import('./run-completion')).mayCompleteIssue(issue, source.userId))
      if (!retired) {
        const { rows: tasks } = await client.query(`SELECT t.status,t."sourceEventId" AS "requestEpoch",a.output->>'requestEpoch' AS epoch,t."attemptId",a.id FROM factory_attempts a
          JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2`, [source.id, source.userId])
        retired = tasks.some(task => task.status !== 'running' || (task.epoch && task.requestEpoch !== task.epoch) || task.attemptId !== task.id)
      }
      // Settle cancelled or replaced attempts silently. They need no setup card.
      if (retired) receipt = { ...prior, state: 'stopped' }
      else if (target && await (await import('./factory/candidate-recheck')).candidateRecheckPinsRun(client, source.userId, source.id))
        throw new ActionFailureError('runInvalid')
      return withDatabaseClient(client, async () => {
        let continuation: Continuation | null = null
        if (!retired && target && source.agentDefinition && source.issueId) {
          const created = await createProviderContinuationRun(pool, client, source, issue, target)
          receipt = { ...receipt, state: 'switched', to: choice(target.entry), retryRunId: created.runId, nextDefinitionDigest: created.definitionDigest }
          continuation = { runId: created.runId, previousRunId: source.id, deviceId: target.deviceId, cloud: target.kind === 'cloud', workspaceId: target.workspaceId }
        }
        await client.query(`UPDATE agent_runs SET report=COALESCE(report,'{}'::jsonb)||jsonb_build_object('modelFallback',$3::jsonb),"updatedAt"=now() WHERE id=$1 AND "userId"=$2`, [source.id, source.userId, JSON.stringify(receipt)])
        await runListChanged(client, source.id)
        await runChanged(client, source.id)
        if (retired) return null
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
        return continuation
      })
    })
    return result && 'prior' in result ? replayContinuation(pool, result.source, result.prior) : result
  })
}

async function replayContinuation(pool: Pool, source: Run, receipt: ModelFallbackRecord): Promise<Continuation | null> {
  const next = receipt.retryRunId ? await readSource(pool, source.userId, receipt.retryRunId) : null
  if (!source.workspaceId || !next?.deviceId || next.workspaceId !== source.workspaceId || next.stopRequestedAt ||
    next.status !== 'queued' || !await providerContinuationLaunchMatches(pool, source, next)) return null
  await assertRunProjectResources(pool, next)
  return { runId: next.id, previousRunId: source.id, deviceId: next.deviceId,
    cloud: next.agentDefinition?.executionIdentity?.billingAccount.runtime.kind === 'e2b', workspaceId: source.workspaceId }
}

/** The existing dispatcher retains all owner, workspace, location and device
 * constraints. Attempted entries cannot re-enter the same recovery chain. */
export async function recoverProviderFailure(pool: Pool, userId: string, runId: string): Promise<Continuation | null> {
  const source = await readSource(pool, userId, runId)
  if (!source || source.stopReason !== 'provider_failure' || source.status !== 'failed' || hasNativeThreadGoal(source.agentDefinition)) return null
  const initial = record(source)
  if (!initial) return null
  if (source.stopRequestedAt) return initial.state === 'pending' ? settle(pool, source, initial) : null
  if (initial.state !== 'pending' && initial.state !== 'switched') return null
  const workspaceId = source.workspaceId
  if (!workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  try {
    const { withProjectResourceLease } = await import('./project-resources/store')
    return await withProjectResourceLease(userId, workspaceId, async () => {
      if (initial.state === 'switched') return replayContinuation(pool, source, initial)
      // Refuse an obsolete source before choosing credentials or preparing a
      // runtime. The same lease pins resources through the handoff's commit.
      await assertRunProjectResources(pool, source)
      return recoverAuthorizedProviderFailure(pool, source, initial)
    })
  } catch (error) {
    if (!isProjectExecutionRefusal(error)) throw error
    if (initial.state === 'switched') return null // The already committed handoff remains historical fact.
    // Completion and worker-token revocation have already committed. Reuse
    // the terminal intent receipt so replay cannot keep preparing runtimes.
    return settle(pool, source, { ...initial, state: 'stopped', reasons: [{ choice: initial.from, reason: error.code }] })
  }
}

async function prepareFallbackTarget(
  pool: Pool, scope: Scope, source: Run, origin: { remoteUrl: string | null },
  selected: Exclude<ModelDispatch, { kind: 'none' }>, checkpointUnavailable: boolean,
) {
  const userId = source.userId
  if (selected.kind === 'device' && origin.remoteUrl) {
    const repo = await (await import('./device-repositories')).ensureDeviceRepository(userId, selected.deviceId, origin.remoteUrl)
    return { ...selected, deviceRepoId: repo.id, botId: scope.botId, workspaceId: scope.workspaceId }
  }
  if (selected.kind !== 'cloud' || checkpointUnavailable) return undefined
  const botId = scope.botId ?? await (await import('./computer/auto-runtime')).ensureCoordinatorBot(pool, { userId, workspaceId: scope.workspaceId })
  const { rows: [runtime] } = await pool.query<{ agentId: string; deviceId: string; repoId: string }>(`SELECT rt."agentId",a."deviceId",rt."repoId" FROM bot_cloud_runtimes rt
    JOIN agents a ON a.id=rt."agentId" AND a."userId"=rt."ownerId"
    WHERE rt."botId"=$1 AND rt."ownerId"=$2 AND rt."workspaceId"=$3 AND rt.harness=$4`, [botId, userId, scope.workspaceId, selected.harness])
  if (!runtime) return undefined
  const binding = selected.entry.source.kind === 'subscription' ? await bindAgentToConnection(pool, scope, runtime.agentId, selected.harness, selected.entry.source.connectionId, selected.model) : undefined
  const ready = await (await import('./computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, { userId, workspaceId: scope.workspaceId }, {
    botId, agentId: runtime.agentId, harness: selected.harness, model: selected.model, withoutBot: source.botId === null,
    ...(origin.remoteUrl ? { repo: origin.remoteUrl } : {}), ...(binding ? { subscriptionBindingId: binding } : {}),
    ...(selected.entry.source.kind === 'api_key' ? { apiKeyId: selected.entry.source.keyId } : {}) })
  if (!ready || ready.agentId !== runtime.agentId) return undefined
  // Waking a Bot may replace its cloud device and repository while retaining the Agent id. Use its newly authorized placement.
  const { rows: [current] } = await pool.query<{ deviceId: string; repoId: string }>(`SELECT a."deviceId",rt."repoId" FROM bot_cloud_runtimes rt
    JOIN agents a ON a.id=rt."agentId" AND a."userId"=rt."ownerId"
    JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=rt."ownerId" AND d.kind='cloud' AND d.enabled=true
    JOIN device_repos repo ON repo.id=rt."repoId" AND repo."userId"=rt."ownerId" AND repo."deviceId"=d.id
    WHERE rt."botId"=$1 AND rt."ownerId"=$2 AND rt."workspaceId"=$3 AND rt.harness=$4 AND rt."agentId"=$5`,
  [botId, userId, scope.workspaceId, selected.harness, ready.agentId])
  if (!current) return undefined
  const repoId = origin.remoteUrl ? (await (await import('./device-repositories')).ensureDeviceRepository(userId, current.deviceId, origin.remoteUrl)).id : current.repoId
  return {
    ...selected, agentId: ready.agentId, deviceId: current.deviceId, deviceRepoId: repoId,
    subscriptionBindingId: binding, botId, workspaceId: scope.workspaceId,
  }
}

async function recoverAuthorizedProviderFailure(pool: Pool, source: Run, initial: ModelFallbackRecord): Promise<Continuation | null> {
  const userId = source.userId
  // The host can pin an otherwise preference-driven check. Neither a pin nor
  // an explicit pick attempted any other model from the current settings.
  const pinned = await (await import('./factory/candidate-recheck')).candidateRecheckPinsRun(pool, userId, source.id)
  if (pinned || source.agentDefinition?.modelDispatch?.mode !== 'preference') {
    const { kind } = providerFailureSchema.parse(source.report?.providerFailure)
    const reason = kind === 'balance' ? 'balance'
      : kind === 'auth' ? initial.from.source === 'subscription' ? 'expired' : 'keyRefused' : 'providerUnavailable'
    return settle(pool, source, unavailableRecord(initial, 'picked', [{ choice: initial.from, reason }]))
  }
  const scope = await fallbackScope(pool, source), stored = await readOrder(pool, scope), harness = threadHarness(source)
  const attempted = await attemptedEntries(pool, source, stored.entries.filter(entry => entry.harness === harness))
  const skipped: SkippedEntry[] = []
  const blocked = async (remaining: SkippedEntry[] = []) => {
    const rejected = skipped.concat(remaining)
    // Re-read visible choices after admission. Removed credentials or models
    // must not reappear on this thread's card (decision 2026-11-17-1800).
    const candidates = await orderCandidates(pool, scope)
    const entries = (await readOrder(pool, scope, candidates)).entries.filter(entry => entry.harness === harness)
    const states = await credentialStates(pool, scope, entries, candidates, undefined, { probe: false })
    const reasons = entries.map(entry => {
      const state = states.get(entry.id)?.credential
      const reason = state && !state.usable ? state.reason : rejected.find(item => entryKey(item.entry) === entryKey(entry))?.block.reason
        ?? (attempted.has(attemptKey(entry)) ? 'alreadyTried' : 'noDevice')
      return { choice: choice(entry), reason }
    })
    return settle(pool, source, unavailableRecord({ ...initial, attempted: [...attempted] }, 'blocked', reasons))
  }
  if (source.questionContinuation || profileFixedModel(source.agentDefinition.agentProfile) !== undefined) return blocked()
  const { rows: [origin] } = await pool.query<{ kind: string; repoPath: string | null; remoteUrl: string | null }>(`SELECT d.kind,repo."repoPath",repo."remoteUrl" FROM devices d
    LEFT JOIN device_repos repo ON repo.id=$3 AND repo."userId"=$2 WHERE d.id=$1 AND d."ownerId"=$2`, [source.deviceId, source.userId, source.deviceRepoId])
  if (!origin) return blocked()
  const location = origin.kind === 'cloud' && !source.agentDefinition.allowLocalRecovery ? 'cloud' : source.agentDefinition.modelDispatch.location
  // A monitor's candidate environment is fixed. Its next model must run on that same machine; Factory admission rechecks the exact repository.
  const monitor = (await pool.query(`SELECT 1 FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
    WHERE t."userId"=$1 AND a."runId"=$2 AND t.stage='monitor'`, [userId, source.id])).rowCount !== 0
  const checkpointUnavailable = source.report?.providerCheckpoint === 'unavailable'
  for (let index = 0; index <= stored.entries.length; index++) {
    const selected: ModelDispatch = await resolveModelDispatch(pool, scope, null, location, source.agentDefinition.pinnedDeviceId ?? ((monitor || checkpointUnavailable) && origin.kind === 'local' ? source.deviceId ?? undefined : undefined),
      { excludeEntryKeys: [...attempted].map(key => decodeURIComponent(key)), cloudPurpose: origin.remoteUrl ? 'task' : 'desktop', harness })
    if (selected.kind === 'none') return blocked(selected.skipped)
    attempted.add(attemptKey(selected.entry))
    const skip = (reason: 'missing' | 'noDevice' = 'noDevice') => { skipped.push({ entry: selected.entry, block: { usable: false, reason } }) }
    try {
      // A compatible source does not authorize another runtime or harness; check each target before creating a repo, Bot or cloud preparation.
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
      // Selection and admission are separate authorized reads; a removed credential or device marks this candidate unavailable, while unexpected faults propagate.
      if (error instanceof ActionFailureError && ['executionAccountUnavailable', 'executionModelUnknown', 'agentNoDevice', 'agentHarnessMissing'].includes(error.code)) {
        skip(error.code.startsWith('execution') ? 'missing' : 'noDevice'); continue
      }
      if (error instanceof ComputerError && [403, 404, 409].includes(error.status)) { skip(); continue }
      throw error
    }
    skip()
  }
  return blocked()
}

/** Commit the handoff before acknowledging the completed worker. Parking the
 * previous VM revokes its device token, so only the durable host workflow may
 * do the next run's database work and retry a retained-machine wake. */
export async function launchProviderContinuation(userId: string, continuation: Continuation | null) {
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
