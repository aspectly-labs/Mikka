import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { admitWorkThread } from '../threads/store'
import { scheduleThreadTitle } from '@/lib/thread-title-schedule'
import { personalMailboxEnabled } from '../personal-mailbox-config'
import 'server-only'
import { runtimeEnv } from '@/lib/env/server'
import { admitProfileSelection } from '@/lib/factory/profile-admission'
import type { FactoryQueueContext } from '@/lib/factory/dispatch'
import type { FactoryExecutionEnvelope } from '@/lib/factory/execution-envelope'
import { freezeExecutionIdentity, revalidateExecutionIdentity, ExecutionIdentityError } from '../execution-identity'
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, agents, deviceRepos, issues } from '../db/schema'
import { checkoutSourceForIssue, runCheckoutColumns } from '../project-resources/run-checkout'
import { connectForCommitEffects } from '../db/commit-effects'
import { z } from 'zod'
import { runPromptParts } from '@/lib/run-prompt'
import { freezeWorkerDefinition, type WorkerModelDispatch } from '@/lib/agent-kit/worker'
import { captureTraceContext } from '@/lib/tracing/context'
import type { AgentExecution } from '@/lib/agent-kit/store'
import { ComputerError } from './store'
import { hasE2BRuntimeCredential } from '../secrets/e2b-owner-sql'
import { RunModelMissingError } from './run-model'
import { runCredentialSource, type RunApiKey } from '@/lib/run-credential-source'
import { cloudTaskTarget } from './cloud-task-target'
import { writeQueuedThreadPlaceholder } from './queued-thread-placeholder'
import { isMachineSize, provisionableMachineSize } from '../cloud-computer/machine-pricing'
import { hostedTaskEnabled, verifiedMachineQuota } from '../cloud-computer/sponsored-task'
import { selectTaskProvider, taskComputeSku, taskMachinePlanLimit, TaskProviderAdmissionUnavailable } from '../cloud-computer/task-provider-admission'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { resolveRunOrigin, type RunOrigin, type RunOriginRef } from '@/lib/run-origin'
import type { ProjectExecutionSnapshot } from '@/lib/project-resources/contracts'
import { requestedRunSettings, storedRunSettings, withRequestedEffort } from '@/lib/task-run-settings'
import { assertFrozenProjectExecution, assertProjectExecutionTarget, requireProjectResourceLease } from '@/lib/project-resources/store'
import { initializeWorkVisibility } from '@/lib/settings/work-creation'

type QueueCloudRunActor = { userId: string; workspaceId: string }

type QueueCloudRunInput = {
  botId: string; issueId: string; agentId: string; deviceRepoId: string; title: string; body: string; note?: string
  /** A fork already contains a bounded, authorized transcript. */
  forkPrompt?: string
  /** Explicit host-owned Fork; unlike a continuation, it has a new Thread. */
  forkParentRunId?: string
  /** Spawn copies the source configuration but starts an independent history. */
  spawnThread?: true
  /** Host recovery guidance belongs to execution instructions, never the person's run note. */
  executionNote?: string
  /** The run keeps no bot of its own, like the run it continues (an MCP client's): it still runs on `botId`'s computer. */
  withoutBot?: boolean
  /** Required (lib/computer/run-model.ts): a new run's from 优先使用的模型, a thread's next run its own. Never 'auto' or empty. */
  model: string
  /** Host-recorded preference or explicit choice; the resolved model alone grants no fallback. */
  modelDispatch?: WorkerModelDispatch
  agentProfile?: Parameters<typeof freezeWorkerDefinition>[0]['agentProfile']
  policyCeiling?: Parameters<typeof freezeWorkerDefinition>[0]['policyCeiling']
  /** The run this one continues, named in the error when the model is missing. */
  threadRunId?: string
  /** Host provider recovery retains resource configuration without inheriting a native session or Profile. */
  refreshTaskEnvironment?: true
  /** Explicit Environment pin inherited by a non-destructive Fork (`null` pins no Environment). */
  pinnedEnvironmentId?: string | null
  frozenSourceRunId?: string
  idempotencyKey?: string; execution?: AgentExecution
  /** A quota continuation's key (lib/run-quota.ts): frozen as given instead of choosing the credential. */
  apiKey?: RunApiKey
  /** A quota continuation's Mikka-额度 slot (lib/run-quota.ts): frozen as given instead of choosing the credential. */
  credits?: { model: string }
  /** The API key the 优先使用的模型 entry names; used only when the run may use it (lib/run-credential-source.ts). */
  apiKeyId?: string
  /** The dispatcher's exact subscription selection; an id is reauthorized here, never an owner grant. */
  subscriptionBindingId?: string
  /** An investigation that changes nothing: read-only policy and no task branch. */
  readOnly?: boolean
  /** Explicit Warp Factory GitHub write capability seal (false suppresses cloud push admission & run_publications). */
  allowGitHubWrite?: boolean
  /** Unified Warp Factory execution envelope frozen into agentDefinition. */
  factoryExecution?: FactoryExecutionEnvelope
  /** Internal host placement grant, never a model/tool argument. The current owner source can only narrow it. */
  allowLocalRecovery?: true
  sourceEventId?: string
  /** Optional control directive for a continuation run's followUp (compact, allowed slash command, or literal client_composed, #3333). */
  followUpControl?: import('@mikka/protocol/device').RunAssignment['followUpControl']
  /** Evidence-only entry provenance (lib/run-origin.ts). A host continuation
   * copies its source run's. Every production caller passes it explicitly;
   * lib/run-origin-writes.test.ts enumerates the call sites. */
  origin?: RunOrigin; originRef?: RunOriginRef | null
}

async function checkIdempotentReplay(
  client: PoolClient,
  actor: QueueCloudRunActor,
  input: QueueCloudRunInput,
  runId: string,
  target: { deviceId: string; harness: string },
  prompt: string,
  selectionFingerprint: string,
): Promise<boolean> {
  const priorRun = (await client.query(`SELECT r."userId",r."issueId",r."agentId",r."deviceId",r."deviceRepoId",r.prompt,r."agentDefinition",r."dispatchFingerprint",r."botId" AS "runBotId",b."botId",b."workspaceId"
        FROM agent_runs r LEFT JOIN computer_run_bindings b ON b."runId"=r.id WHERE r.id=$1`, [runId])).rows[0]
  if (!priorRun) return false
  if (priorRun.userId !== actor.userId || priorRun.issueId !== input.issueId || priorRun.agentId !== input.agentId || priorRun.deviceId !== target.deviceId || priorRun.deviceRepoId !== input.deviceRepoId || priorRun.runBotId !== (input.withoutBot ? null : input.botId) || priorRun.botId !== input.botId || priorRun.workspaceId !== actor.workspaceId || priorRun.prompt !== prompt) throw new ComputerError(409, 'Task request changed')
  if ((!priorRun.agentDefinition || priorRun.agentDefinition.harness !== target.harness || (priorRun.agentDefinition.parent?.executionId ?? null) !== (input.execution?.id ?? null))) throw new ComputerError(409, 'Task request changed')
  if (priorRun.dispatchFingerprint ? priorRun.dispatchFingerprint !== selectionFingerprint : input.subscriptionBindingId && priorRun.agentDefinition.subscription?.bindingId !== input.subscriptionBindingId) throw new ComputerError(409, 'Task request changed')
  await revalidateExecutionIdentity(client, { ...priorRun, botId: priorRun.runBotId })
  return true
}

type CloudTaskTargetRow = NonNullable<Awaited<ReturnType<typeof cloudTaskTarget>>>

async function buildFrozenWorkerDefinition(
  client: PoolClient,
  actor: QueueCloudRunActor,
  input: QueueCloudRunInput,
  target: CloudTaskTargetRow,
  instructions: string,
  prompt: string,
  allowLocalRecovery: true | undefined,
  model: string,
  runBotId: string | null,
) {
  // Every cloud run freezes its definition (Agent, model, credential source) when it is created (orchestration.md § 5):
  // the Agent's subscription bound here, else the person's API key. The key is opened only when the run is claimed.
  const { subscription, apiKey, credits } = await cloudRunCredentials(client, actor, input, runBotId, target.harness, model)
  const frozen = freezeWorkerDefinition({ harness: target.harness, instructions, prompt, parent: input.execution?.snapshot ?? null, executionId: input.execution?.id ?? null, subscription, apiKey, credits, model, modelDispatch: input.modelDispatch, agentProfile: input.agentProfile, policyCeiling: input.policyCeiling, allowLocalRecovery, mailboxEnabled: personalMailboxEnabled(), mailboxScope: { botId: runBotId, workspaceId: actor.workspaceId }, readOnly: input.readOnly })
  if (input.followUpControl) frozen.followUpControl = input.followUpControl
  return frozen
}

async function resolveComputeAndEnvironment(
  client: PoolClient,
  actor: QueueCloudRunActor,
  input: QueueCloudRunInput,
  target: CloudTaskTargetRow,
  repository: { repoPath: string; remoteUrl: string | null },
  settings: ReturnType<typeof storedRunSettings>,
  sponsored: boolean,
  projectExecution: ProjectExecutionSnapshot,
  frozen: ReturnType<typeof freezeWorkerDefinition>,
) {
  const tx = drizzle(client)
  const sourceId = input.frozenSourceRunId ?? input.threadRunId
  if (input.forkParentRunId) {
    const [parent] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.id, input.forkParentRunId), eq(agentRuns.userId, actor.userId),
      eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.issueId, input.issueId), isNull(agentRuns.deletedAt),
    )).for('share')
    if (!parent) throw new ComputerError(404, 'Original task execution is unavailable')
  }
  const [prior] = sourceId ? await tx.select({
    agentDefinition: agentRuns.agentDefinition, baseBranch: agentRuns.baseBranch, threadId: agentRuns.threadId,
  }).from(agentRuns).where(and(
    eq(agentRuns.id, sourceId), eq(agentRuns.userId, actor.userId),
    eq(agentRuns.workspaceId, actor.workspaceId), eq(agentRuns.issueId, input.issueId),
  )).for('share') : []
  if (sourceId && !prior) throw new ComputerError(409, 'Original task execution is unavailable')
  const { resolveContinuationEnvironment } = await import('@/lib/project-resources/continuation-environment')
  const retainSource = prior ? resolveContinuationEnvironment({
    sourceEnvironmentId: prior.agentDefinition?.projectExecution?.environment?.id ?? null,
    sourceHasExecution: Boolean(prior.agentDefinition?.projectExecution),
    sourceEnvironmentChosen: Boolean(prior.agentDefinition?.projectExecution?.environment?.chosen),
    refreshTaskEnvironment: input.refreshTaskEnvironment === true,
  }).retainSourceSnapshot : false
  if (retainSource && prior) {
    const { assertRunProjectExecution } = await import('@/lib/project-resources/run-lease')
    assertRunProjectExecution(prior, prior.agentDefinition?.projectExecution, projectExecution)
  }
  const effectiveExecution = retainSource && prior ? prior.agentDefinition?.projectExecution : projectExecution
  if (effectiveExecution) {
    assertFrozenProjectExecution(effectiveExecution, projectExecution)
    frozen.projectExecution = structuredClone(effectiveExecution)
  }
  const threadPreferredSize = typeof prior?.agentDefinition?.preferredMachineSize === 'string' && isMachineSize(prior.agentDefinition.preferredMachineSize)
    ? prior.agentDefinition.preferredMachineSize : undefined
  if (threadPreferredSize) frozen.preferredMachineSize = threadPreferredSize
  const effectiveBaseBranch = effectiveExecution ? effectiveExecution.baseBranch : retainSource && prior ? prior.baseBranch : projectExecution.baseBranch
  const earlierPlacement = prior?.agentDefinition?.taskMachine
  const planLimit = await taskMachinePlanLimit(actor.workspaceId)
  if (planLimit === null) throw new ComputerError(409, 'Task machine size is unavailable on this workspace plan.')
  if (repository.remoteUrl) {
    const { provider, source } = await selectTaskProvider(actor, sponsored, earlierPlacement ? 'cloudflare' : undefined)
    if (source === 'remote') delete frozen.allowLocalRecovery
    const requestedSize = threadPreferredSize ?? settings.machineSize ?? effectiveExecution?.environment?.defaultMachineSize
    const compute = taskComputeSku(provider, {
      cloudflare: requestedSize, e2b: threadPreferredSize ? undefined : effectiveExecution?.environment?.e2bMachineSize ?? undefined,
    }, verifiedMachineQuota(), planLimit)
    if (!compute) throw new ComputerError(409, 'Task machine size is unavailable on this workspace plan.')
    frozen.taskCompute = compute
    if (frozen.taskCompute.provider === 'cloudflare') {
      if (!hostedTaskEnabled(actor.workspaceId) || !effectiveExecution?.repositoryKey || !['codex', 'claude_code'].includes(target.harness)) {
        throw new TaskProviderAdmissionUnavailable('cloudflare')
      }
      const provision = requestedSize ? provisionableMachineSize(requestedSize, verifiedMachineQuota()) : null
      frozen.taskMachine = { provider: 'cloudflare', payer: 'mikka', ownerId: actor.userId, workspaceId: actor.workspaceId,
        taskId: input.issueId, botId: input.botId, repositoryKey: effectiveExecution.repositoryKey,
        requestEventId: sponsored ? input.sourceEventId! : source === 'previous' ? earlierPlacement?.requestEventId ?? null : null,
        size: frozen.taskCompute.size,
        ...(provision && provision.requested !== compute.size
          ? { requestedSize: provision.requested, sizeReason: compute.size !== provision.size ? 'plan_limit' : provision.adjusted ?? undefined } : {}) }
    } else {
      await admitE2BCompute(client, actor.userId, frozen, compute, planLimit)
    }
  } else if (sponsored) {
    throw new ComputerError(409, 'Cloudflare coding task requires a repository.')
  }
  return { sourceId, prior, effectiveExecution, effectiveBaseBranch }
}

/** Issue access is checked by the caller. Queue and Bot binding are committed
 * together so the cloud worker never observes an unbound queued run. The
 * workspace 电脑 policy governs computer use only: a computer task (its
 * repository has no remote, so it needs the desktop) is refused under deny; a
 * repository task (a remote, run on a task machine without a desktop) is not.
 * factoryContext comes only from the locked host dispatch; it preserves Profile
 * recovery admission independently of the parent computer's current state. */
export async function queueCloudRun(pool: Pool, actor: QueueCloudRunActor, input: QueueCloudRunInput,
  existing?: PoolClient, factoryContext?: FactoryQueueContext, projectExecution?: ProjectExecutionSnapshot): Promise<{ runId: string }> {
  if (input.idempotencyKey !== undefined && (input.idempotencyKey.length < 1 || input.idempotencyKey.length > 256)) throw new ComputerError(400, 'Invalid task request')
  if (input.subscriptionBindingId !== undefined && (!z.uuid().safeParse(input.subscriptionBindingId).success || input.apiKeyId || input.apiKey)) throw new ComputerError(400, 'Invalid task request')
  const digest = input.idempotencyKey === undefined ? undefined : createHash('sha256').update(JSON.stringify([actor.userId, input.idempotencyKey])).digest('hex')
  const runId = digest ? `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}` : randomUUID()
  // A run is never frozen without its model: a caller that left it out fails here, before anything is written.
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!model || model === 'auto' || (input.apiKey && input.apiKey.model !== model)) {
    const error = new RunModelMissingError(runId, input.threadRunId ?? null)
    console.error(JSON.stringify({ msg: 'cloud_run_model_missing', runId, threadRunId: input.threadRunId ?? null, issueId: input.issueId, agentId: input.agentId }))
    throw error
  }
  // Validate the entry before taking a connection: an invalid ref must not leak one.
  // The web default is for legacy tests; the write guard enumerates every
  // production caller so none can rely on it silently.
  const entry = resolveRunOrigin({ explicit: input.origin ? { origin: input.origin, originRef: input.originRef } : null, defaultOrigin: 'web' })
  if (!projectExecution) return resolveProjectExecutionAndQueue(pool, actor, input, existing, factoryContext)
  requireProjectResourceLease(actor.userId, actor.workspaceId)
  // Standalone callers can supply their own pg pool. Observe it before the
  // checkout, so run notifications follow its actual commit or rollback.
  const client = existing ?? await connectForCommitEffects(pool)
  try {
    if (!existing) await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
    if (digest) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-task:${digest}`])
    const request = input.sourceEventId ? (await client.query(`SELECT payload->'taskDestination' AS destination,COALESCE(payload->'taskCommand'->'run',payload->'threadRunSettings') AS run FROM coordinator_events
      WHERE id=$1 AND "userId"=$2 AND kind='user_message' AND ("issueId"=$3 OR "issueId" IS NULL) FOR SHARE`, [input.sourceEventId, actor.userId, input.issueId])).rows[0] : undefined
    const sponsored = request?.destination?.kind === 'cloud' && request.destination.provider === 'cloudflare'
    // The request's run settings apply to the thread it starts, not to a continuation.
    const settings = !input.threadRunId && request ? storedRunSettings(request.run, input.sourceEventId) : {}
    if (input.modelDispatch) input = { ...input, modelDispatch: withRequestedEffort(input.modelDispatch, settings, model) }
    const allowLocalRecovery = input.allowLocalRecovery === true && request && request.destination == null ? true as const : undefined
    // Absent stays byte-compatible with historical fingerprints; a replay
    // cannot upgrade an old cloud-only run to a newly inferred permission.
    const selectionFingerprint = createHash('sha256').update(JSON.stringify([input.subscriptionBindingId ?? null, model, input.apiKeyId ?? null, input.apiKey ?? null, ...(allowLocalRecovery ? [{ allowLocalRecovery }] : []), ...(sponsored ? [{ cloudflareRequest: input.sourceEventId }] : []), ...(input.modelDispatch ? [{ modelDispatch: input.modelDispatch }] : []), ...(input.agentProfile ? [{ agentProfile: input.agentProfile }] : []), ...(input.policyCeiling ? [{ policyCeiling: input.policyCeiling }] : []), ...(settings.visibility ? [{ visibility: settings.visibility }] : []), ...(input.followUpControl ? [{ followUpControl: input.followUpControl }] : [])])).digest('hex')
    const target = await cloudTaskTarget(client, actor, input)
    if (!target) throw new ComputerError(409, 'Bot computer task is unavailable')
    const { rows: [repository] } = await client.query<{ repoPath: string; remoteUrl: string | null }>('SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2 AND "deviceId"=$3 FOR SHARE', [input.deviceRepoId, actor.userId, target.deviceId])
    if (!repository) throw new ComputerError(409, 'Bot computer task is unavailable')
    assertProjectExecutionTarget(projectExecution, { userId: actor.userId, workspaceId: actor.workspaceId, repositoryKey: repository.remoteUrl ? repository.repoPath : null, runtime: 'cloud', harness: target.harness })
    const instructions = [target.instructions, input.agentProfile?.instructions, input.executionNote].filter(Boolean).join('\n\n')
    const { prompt, taskLength: promptTaskLength } = input.forkPrompt === undefined
      ? runPromptParts(input.title, input.body, instructions, input.note)
      : { prompt: input.forkPrompt, taskLength: input.forkPrompt.length }
    if (digest && await checkIdempotentReplay(client, actor, input, runId, target, prompt, selectionFingerprint)) {
      if (!existing) await client.query('COMMIT')
      return { runId }
    }
    const runBotId = input.withoutBot ? null : input.botId
    const frozen = await buildFrozenWorkerDefinition(client, actor, input, target, instructions, prompt, allowLocalRecovery, model, runBotId)
    const tx = drizzle(client)
    const { sourceId, prior, effectiveExecution, effectiveBaseBranch } = await resolveComputeAndEnvironment(client, actor, input, target, repository, settings, sponsored, projectExecution, frozen)
    if (input.factoryExecution) {
      frozen.factoryExecution = input.factoryExecution
      if (input.factoryExecution.readOnly) frozen.readOnly = true
    }
    frozen.definitionDigest = workerDefinitionDigest(frozen)
    frozen.executionIdentity = await freezeExecutionIdentity(client, { userId: actor.userId, botId: runBotId, deviceId: target.deviceId, agentDefinition: frozen }, undefined, actor.workspaceId)
    const profileOriginRunId = await admitProfileSelection(client, { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: input.issueId, harness: target.harness, model: frozen.model, apiKeyId: frozen.apiKey?.keyId, subscriptionBindingId: frozen.subscription?.bindingId, selection: input.agentProfile, sourceRunId: input.threadRunId,
      ...(factoryContext ? { factoryContext } : {}) })
    if (profileOriginRunId) { frozen.profileOriginRunId = profileOriginRunId; frozen.definitionDigest = workerDefinitionDigest(frozen) }
    // A writable github.com run gets its task branch here, like a local run's (decision 2026-11-02-1600).
    const githubWriteBlocked = Boolean(input.readOnly || input.allowGitHubWrite === false || input.factoryExecution?.githubWriteAllowed === false)
    const github = githubWriteBlocked ? false : (await client.query('SELECT 1 FROM device_repos WHERE id=$1 AND "userId"=$2 AND "repoPath" LIKE \'v2/github.com/%\'', [input.deviceRepoId, actor.userId])).rowCount === 1
    const push = !github ? null : await (await import('./cloud-push')).admitCloudPush(client, { userId: actor.userId, issueId: input.issueId, agentId: input.agentId, deviceId: target.deviceId, deviceRepoId: input.deviceRepoId, baseBranch: effectiveBaseBranch, workspaceId: actor.workspaceId, now: new Date() })
    const agentDefinition = push ? { ...frozen, repositoryAdmission: push.admission } : frozen
    const threadId = await admitWorkThread(tx, {
      workspaceId: actor.workspaceId, ownerId: actor.userId, issueId: input.issueId, botId: runBotId,
      environmentId: effectiveExecution?.environment?.id ?? null, source: input.spawnThread ? undefined : factoryContext?.repositoryThread ?? prior,
    })
    const traceContext = captureTraceContext({ runId, threadId: threadId ?? undefined, taskId: input.issueId, posthogDistinctId: actor.userId, ...(push?.publication.identifier ? { taskNumber: push.publication.identifier } : {}) })
    if (traceContext) agentDefinition.traceContext = traceContext
    // The conversation is named once this commits (decision 2026-11-13-1405); a run that continues one takes its title.
    scheduleThreadTitle(client, runId, actor.userId, 'created')
    await tx.insert(agentRuns).values({
      id: runId, userId: actor.userId, workspaceId: actor.workspaceId, threadId, issueId: input.issueId,
      agentId: input.agentId, deviceId: target.deviceId, deviceRepoId: input.deviceRepoId, botId: runBotId,
      ...(input.forkParentRunId ? { parentRunId: input.forkParentRunId, threadRelation: 'fork' as const } : {}),
      status: 'queued', kind: 'implement', baseBranch: effectiveBaseBranch, prompt, promptTaskStart: 0, promptTaskLength,
      agentDefinition, dispatchFingerprint: digest ? selectionFingerprint : null, origin: entry.origin, originRef: entry.originRef ?? null,
    })
    // Recovery/continuation callers link this row after queueing. Their source
    // arguments, not the not-yet-linked row, identify the existing thread.
    if (!sourceId && !factoryContext?.repositoryThread) await initializeWorkVisibility(client, actor, { kind: 'thread', id: runId, visibility: settings.visibility })
    if (push) await client.query(`INSERT INTO run_publications ("runId","userId","issueId","scopeVersion","issueTitle","remoteUrl","remoteKey",identifier,branch,"baseBranch","pushApproved")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true)`, [runId, push.publication.userId, push.publication.issueId, push.publication.scopeVersion, push.publication.issueTitle, push.publication.remoteUrl, push.publication.remoteKey, push.publication.identifier, push.publication.branch, push.publication.baseBranch])
    if (settings.pin) await client.query('UPDATE agent_runs SET "conversationPinnedAt"=clock_timestamp() WHERE id=$1', [runId])
    await bindCloudMachine(client, actor, runId, input.botId, frozen.taskMachine ? input.issueId : null)
    await runListChanged(client, runId)
    await runChanged(client, runId)
    if (!existing) await client.query('COMMIT')
    return { runId }
  } catch (error) { if (!existing) await client.query('ROLLBACK'); if (error instanceof ExecutionIdentityError) throw Object.assign(new ComputerError(409, 'Execution identity or resource unavailable'), { cause: error }); throw error } finally { if (!existing) client.release() }
}

type CloudActor = { userId: string; workspaceId: string }

export async function cloudRunCredentials(client: PoolClient, actor: CloudActor, input: {
  agentId: string; subscriptionBindingId?: string; apiKeyId?: string; apiKey?: RunApiKey; credits?: { model: string }
}, runBotId: string | null, harness: WorkerHarness, model: string) {
  const binding = await (await import('./native-run-binding')).nativeRunBinding(client, actor.userId, input.agentId, harness, actor.workspaceId, input.subscriptionBindingId)
  if (input.subscriptionBindingId && (!binding || model !== binding.modelId)) throw new ComputerError(409, 'Bot subscription unavailable')
  const { subscription, apiKey, credits } = input.apiKey ? { subscription: null, apiKey: input.apiKey, credits: undefined }
    : input.credits ? { subscription: null, apiKey: undefined, credits: input.credits }
    : await runCredentialSource(client, { ownerId: actor.userId, botId: runBotId, harness, model, keyId: input.apiKeyId,
    botWorkspaceId: runBotId ? actor.workspaceId : null, choiceWorkspaceId: actor.workspaceId, subscription: binding })
  // A key selected before runtime preparation can be withdrawn during wake.
  if (input.apiKeyId && apiKey?.keyId !== input.apiKeyId) throw new ComputerError(409, 'Bot subscription unavailable')
  if (!subscription && !apiKey && !credits) throw new ComputerError(409,'Bot subscription unavailable')
  // The hosted runner starts a subscription run only on that subscription's own model: a different one is refused here, not at startup.
  if (subscription && subscription.modelId !== model) throw new ComputerError(409, 'Bot subscription unavailable')
  return { subscription, apiKey, credits }
}

type WorkerHarness = Parameters<typeof freezeWorkerDefinition>[0]['harness']

export async function admitE2BCompute(client: PoolClient, userId: string, frozen: ReturnType<typeof freezeWorkerDefinition>,
  compute: import('../cloud-computer/machine-pricing').MachineSku, planLimit: import('../cloud-computer/machine-pricing').MachineGeometry | undefined) {
  if (planLimit && compute.provider === 'e2b') {
    const { sizedTaskTemplate } = await import('../secrets/e2b-runtime')
    const { E2BKeyError } = await import('../secrets/flag')
    try { sizedTaskTemplate(frozen.harness, compute.size, runtimeEnv(), true) }
    catch (error) {
      if (!(error instanceof E2BKeyError)) throw error
      throw new TaskProviderAdmissionUnavailable('e2b', frozen.allowLocalRecovery === true, { cause: error })
    }
    frozen.taskCompute = { ...compute, requireVerifiedHardware: true }
  }
  if (!await hasE2BRuntimeCredential(client, userId)) throw new TaskProviderAdmissionUnavailable('e2b', frozen.allowLocalRecovery === true)
}

export async function bindCloudMachine(client: PoolClient, actor: CloudActor, runId: string, botId: string, sponsoredIssueId: string | null) {
  await client.query('INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)', [runId, botId, actor.workspaceId, actor.userId])
  await writeQueuedThreadPlaceholder(client, actor, runId, botId, sponsoredIssueId)
}

async function resolveProjectExecutionAndQueue(
  pool: Pool,
  actor: QueueCloudRunActor,
  input: QueueCloudRunInput,
  existing?: PoolClient,
  factoryContext?: FactoryQueueContext,
): Promise<{ runId: string }> {
  const sourceRunId = input.frozenSourceRunId ?? input.threadRunId
  const [target] = await drizzle(existing ?? pool).select({ ...runCheckoutColumns, remoteUrl: deviceRepos.remoteUrl, harness: agents.harness })
    .from(deviceRepos)
    .innerJoin(agents, and(eq(agents.id, input.agentId), eq(agents.userId, actor.userId)))
    .innerJoin(issues, and(eq(issues.id, input.issueId), eq(issues.workspaceId, actor.workspaceId), eq(issues.ownershipState, 'bound')))
    .leftJoin(agentRuns, checkoutSourceForIssue(actor.userId, sourceRunId))
    .where(and(eq(deviceRepos.id, input.deviceRepoId), eq(deviceRepos.userId, actor.userId)))
  if (!target) throw new ComputerError(409, 'Bot computer task is unavailable')
  const { withProjectExecution } = await import('@/lib/project-resources/store')
  let environmentId: string | null | undefined
  let preserveChosen: boolean | undefined
  let frozenCheckout = false
  let baseBranch = target.baseBranch
  if (sourceRunId) {
    const { continuationCheckout } = await import('@/lib/project-resources/continuation-environment')
    const checkout = continuationCheckout(target, input.refreshTaskEnvironment === true)
    environmentId = checkout.environmentId
    preserveChosen = checkout.preserveChosen
    frozenCheckout = checkout.frozenCheckout
    baseBranch = checkout.baseBranch
  } else if (factoryContext?.repositoryThread) {
    environmentId = factoryContext.repositoryThread.environmentId
    preserveChosen = false
  } else if (input.pinnedEnvironmentId !== undefined) {
    environmentId = input.pinnedEnvironmentId
    preserveChosen = false
  } else {
    environmentId = (await requestedRunSettings(existing ?? pool, actor.userId, input.sourceEventId)).environmentId
  }
  return withProjectExecution({ userId: actor.userId, botId: input.withoutBot ? null : input.botId, workspaceId: actor.workspaceId, issueId: input.issueId, repositoryKey: target.remoteUrl ? target.repoPath : null, baseBranch, runtime: 'cloud', harness: target.harness, frozenCheckout, ...(environmentId !== undefined ? { environmentId, ...(preserveChosen !== undefined ? { preserveChosen } : {}) } : {}) },
    snapshot => queueCloudRun(pool, actor, input, existing, factoryContext, snapshot), Boolean(existing))
}
