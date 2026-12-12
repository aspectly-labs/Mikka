import 'server-only'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agentRuns, coordinatorBots, deviceRepos, devices, threads } from '@/lib/db/schema'
import { workspaceEnvironments } from '@/lib/db/workspace-schema'
import { freezeWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget } from '@/lib/agent-kit/worker'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { initializeWorkVisibility } from '@/lib/settings/work-creation'
import { standaloneRunBound } from '@/lib/tenant-data/thread-bindings'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { ExecutionIdentityError, freezeExecutionIdentity, revalidateExecutionIdentity } from '@/lib/execution-identity'
import { ActionFailureError } from '@/lib/action-error'
import { personalMailboxEnabled } from '@/lib/personal-mailbox-config'
import { captureTraceContext } from '@/lib/tracing/context'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { ensureCoordinatorBot } from '@/lib/computer/auto-runtime'
import { ensureBotTaskRuntime } from '@/lib/computer/task-runtime'
import { ensureRecordedBotHarnessRuntime } from '@/lib/computer/bot-runtime-records'
import { cloudTaskTarget } from '@/lib/computer/cloud-task-target'
import { admitE2BCompute, bindCloudMachine, cloudRunCredentials } from '@/lib/computer/queue-run'
import { threadRunModel, type RunModel } from '@/lib/computer/run-model'
import { ComputerError } from '@/lib/computer/store'
import { cloudReady } from '@/lib/rule-dispatch'
import { bindAgentToConnection, resolveModelDispatch } from '@/lib/model-dispatch'
import { readOrder } from '@/lib/model-order'
import { effectiveAgentHarness } from '@/lib/model-order-plan'
import { withRequestedEffort } from '@/lib/task-run-settings'
import { selectTaskProvider, taskComputeSku, taskMachinePlanLimit } from '@/lib/cloud-computer/task-provider-admission'
import { projectRepositoryKey } from '@/lib/project-resources/contracts'
import { repositorySeed } from '@/lib/project-resources/environment-snapshot-contract'
import { assertFrozenProjectExecution, assertProjectExecutionTarget, environmentRepositoryRows,
  requireProjectResourceLease, withProjectExecution, withProjectResourceLease } from '@/lib/project-resources/store'
import type { StandaloneAdmission } from './standalone-input'

const unavailable = () => new ActionFailureError('executionPlaceInvalid')

/** Resolve the checkout on the caller's workspace lease. withProjectExecution
 * validates the complete configuration and policy against this selection. */
async function initialRepository(input: StandaloneAdmission) {
  if (input.repositoryKey !== undefined) {
    const selected = projectRepositoryKey.safeParse(input.repositoryKey)
    if (!selected.success) throw new ActionFailureError('repoPathInvalid')
    return selected.data
  }
  const { environmentId } = input
  if (!environmentId) return null
  return withProjectResourceLease(input.userId, input.workspaceId, async tx => {
    const [row] = await tx.select({
      configuration: workspaceEnvironments.configuration, repositories: workspaceEnvironments.repositories,
    }).from(workspaceEnvironments).where(and(
      eq(workspaceEnvironments.id, environmentId), eq(workspaceEnvironments.workspaceId, input.workspaceId),
      isNull(workspaceEnvironments.archivedAt),
      or(eq(workspaceEnvironments.scope, 'workspace'), eq(workspaceEnvironments.ownerId, input.userId)),
    ))
    if (!row) throw new ActionFailureError('projectEnvironmentUnavailable')
    const repositories = environmentRepositoryRows(row)
    return repositories.find(repo => repo.primary)?.key ?? repositories.find(repo => repo.clone === 'start')?.key ?? null
  }, true)
}

async function initialModel(client: PoolClient, input: StandaloneAdmission, repositoryKey: string | null) {
  const scope = { ownerId: input.userId, workspaceId: input.workspaceId, botId: null }
  const model = input.model?.id
  let asked = null
  if (model) {
    const order = await readOrder(client, scope)
    const harness = effectiveAgentHarness(order.entries.filter(entry => entry.model === model), order.preferredHarness)
    asked = { harness, model }
  }
  const target = await resolveModelDispatch(pool, scope, asked, 'cloud', undefined, {
    cloudPurpose: repositoryKey ? 'task' : 'desktop', skipCatalogueRefresh: true, probeQuota: false,
  })
  if (target.kind !== 'cloud' || (model && target.model !== model)) throw new ActionFailureError('threadModelUnavailable')
  const dispatch = workerModelDispatchFromTarget(target, { mode: asked ? 'picked' : 'preference', location: 'cloud' })
  return {
    harness: target.harness,
    async select(agentId: string): Promise<RunModel> {
      const source = target.entry.source
      const selection: RunModel = { model: target.model, modelDispatch: withRequestedEffort(dispatch, { model: input.model }, target.model) }
      if (source.kind === 'api_key') selection.apiKeyId = source.keyId
      if (source.kind === 'subscription') selection.subscriptionBindingId = await bindAgentToConnection(
        client, scope, agentId, target.harness, source.connectionId, target.model)
      return selection
    },
  }
}

async function lockedSource(client: PoolClient, input: StandaloneAdmission, botId: string, sourceId: string) {
  const [record] = await db.select({ run: agentRuns, repo: deviceRepos }).from(agentRuns)
    .innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, agentRuns.userId),
      eq(devices.kind, 'cloud'), eq(devices.enabled, true), isNull(devices.removedAt)))
    .innerJoin(deviceRepos, and(eq(deviceRepos.id, agentRuns.deviceRepoId), eq(deviceRepos.deviceId, devices.id),
      eq(deviceRepos.userId, agentRuns.userId)))
    .where(and(eq(agentRuns.id, sourceId), eq(agentRuns.userId, input.userId), eq(agentRuns.workspaceId, input.workspaceId),
      eq(agentRuns.threadId, input.threadId), isNull(agentRuns.issueId), isNull(agentRuns.botId), isNull(agentRuns.deletedAt),
      isNull(agentRuns.parentRunId), isNull(agentRuns.threadReplacedBy), eq(agentRuns.kind, 'implement'), eq(agentRuns.origin, 'web'),
      inArray(agentRuns.status, ['succeeded', 'failed', 'stopped', 'cancelled']))).for('share')
  if (!record) throw new ActionFailureError('threadCannotContinue')
  const { run, repo } = record
  const definition = run.agentDefinition
  const snapshot = definition?.projectExecution
  if (!definition || !snapshot || definition.repositoryAdmission || (snapshot.environment?.id ?? null) !== input.environmentId ||
    (input.repositoryKey !== undefined && input.repositoryKey !== snapshot.repositoryKey) ||
    (input.model && input.model.id !== definition.model) ||
    await standaloneRunBound(client, input.userId, input.workspaceId, sourceId) !== input.threadId ||
    snapshot.baseBranch !== run.baseBranch || definition.taskMachine ||
    (repo.remoteUrl ? !repositoryBindingMatches(repo.repoPath, repo.remoteUrl) || repo.repoPath !== snapshot.repositoryKey
      : snapshot.repositoryKey !== null || repo.localPath !== null || repo.repoPath !== `thread:${input.threadId}`))
    throw new ActionFailureError('threadCannotContinue')
  const binding = await client.query(`SELECT 1 FROM computer_run_bindings b
    JOIN thread_machines m ON m."runId"=b."runId" AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=$1 AND b."ownerId"=$2 AND b."workspaceId"=$3 AND b."botId"=$4 AND m."issueId" IS NULL
      AND m."deviceId"=$5 AND m."repoId"=$6 AND m.state IN ('paused','running') AND m."sandboxId" IS NOT NULL FOR SHARE OF b,m`,
  [sourceId, input.userId, input.workspaceId, botId, repo.deviceId, repo.id])
  const identity = await revalidateExecutionIdentity(client, run)
  if (!binding.rowCount || identity?.workspaceId !== input.workspaceId) throw new ActionFailureError('threadCannotContinue')
  return { run, repo, definition, snapshot }
}

async function firstCheckout(client: PoolClient, input: StandaloneAdmission, deviceId: string, key: string | null) {
  if (key) {
    if (!key.startsWith('v2/github.com/')) throw new ActionFailureError('projectRepositoryDenied')
    const { remote } = repositorySeed(key)
    if (!repositoryBindingMatches(key, remote)) throw new ActionFailureError('projectRepositoryDenied')
    return ensureDeviceRepository(input.userId, deviceId, remote, client)
  }
  const [repo] = await db.insert(deviceRepos).values({
    id: randomUUID(), deviceId, userId: input.userId, repoPath: `thread:${input.threadId}`,
  }).returning()
  if (!repo) throw unavailable()
  return repo
}

/** Caller owns the workspace lease, APP transaction, thread creation and continuation link. */
export async function queueStandaloneCloud(client: PoolClient, input: StandaloneAdmission): Promise<{ runId: string }> {
  const { userId, workspaceId, threadId, message } = input
  if (!message.trim()) throw new ActionFailureError('runInvalid')
  requireProjectResourceLease(userId, workspaceId)
  if (input.machine.kind !== 'cloud' || input.machine.provider === 'cloudflare') throw unavailable()
  return withDatabaseClient(client, async () => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${workspaceId}`])
    const [thread] = await db.select({ environmentId: threads.environmentId }).from(threads).where(and(
      eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId), eq(threads.kind, 'work'),
      isNull(threads.botId), isNull(threads.issueId), isNull(threads.archivedAt))).for('update')
    if (!thread || thread.environmentId !== input.environmentId) throw new ActionFailureError('threadCannotContinue')

    const botId = await ensureCoordinatorBot(pool, input, client)
    const [coordinator] = await db.select().from(coordinatorBots).where(and(eq(coordinatorBots.ownerId, userId),
      eq(coordinatorBots.workspaceId, workspaceId), eq(coordinatorBots.botId, botId))).for('share')
    if (!coordinator) throw unavailable()
    const previous = input.sourceRun ? await lockedSource(client, input, botId, input.sourceRun.id) : null
    const [conflict] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.threadId, threadId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
      previous ? inArray(agentRuns.status, UNFINISHED_RUN_STATUSES) : undefined,
    )).limit(1)
    if (conflict) throw new ActionFailureError('runAlreadyActive', { runId: conflict.id })
    const repositoryKey = previous ? previous.snapshot.repositoryKey : await initialRepository(input)
    const initial = previous ? null : await initialModel(client, input, repositoryKey)
    const harness = previous?.definition.harness ?? initial?.harness
    if (harness !== 'codex' && harness !== 'claude_code') throw unavailable()
    if (!await cloudReady(client, { ownerId: userId, workspaceId, botId, harness })) throw unavailable()

    if (!previous) await ensureBotTaskRuntime(pool, input, botId, client)
    const runtime = await ensureRecordedBotHarnessRuntime(client, input, botId, harness, { freshTask: true })
    if (!runtime || (previous && previous.run.agentId !== runtime.agentId)) throw unavailable()
    const { agentId } = runtime
    const repo = previous?.repo ?? await firstCheckout(client, input, runtime.deviceId, repositoryKey)
    // The Coordinator authorizes the runtime only. Its private checkout never becomes this thread's workspace.
    const target = previous && repositoryKey ? previous.definition : await cloudTaskTarget(client, input, {
      botId, agentId, deviceRepoId: repositoryKey ? repo.id : runtime.repoId,
    })
    if (!target || target.harness !== harness) throw unavailable()

    const selection = initial ? await initial.select(agentId) : threadRunModel(previous?.definition)
    if (!selection?.model || selection.model === 'auto') throw new ActionFailureError('threadModelUnavailable')
    const admitted = await withProjectExecution({ userId, workspaceId, issueId: null, repositoryKey,
      baseBranch: previous ? previous.run.baseBranch : repo.baseBranch, runtime: 'cloud', harness,
      environmentId: input.environmentId, frozenCheckout: Boolean(previous) }, async snapshot => snapshot, true)
    assertProjectExecutionTarget(admitted, { userId, workspaceId, repositoryKey: repo.remoteUrl ? repo.repoPath : null, runtime: 'cloud', harness })
    if (previous) assertFrozenProjectExecution(previous.snapshot, admitted)
    const execution = previous?.snapshot ?? admitted
    const credits = selection.modelDispatch?.entry?.source.kind === 'credits' ? { model: selection.model } : undefined
    const credentials = await cloudRunCredentials(client, input, { agentId, ...selection, credits }, null, harness, selection.model)
      .catch(error => {
        if (error instanceof ComputerError) throw new ActionFailureError('threadModelUnavailable', undefined, undefined, { cause: error })
        throw error
      })
    if (selection.subscriptionBindingId && credentials.subscription?.id !== selection.subscriptionBindingId)
      throw new ActionFailureError('executionAccountUnavailable')
    if (previous && (credentials.subscription?.id !== previous.definition.subscription?.bindingId ||
      credentials.apiKey?.keyId !== previous.definition.apiKey?.keyId || credentials.credits?.model !== previous.definition.credits?.model))
      throw new ActionFailureError('executionAccountUnavailable')
    const frozen = previous ? retryWorkerDefinition(previous.definition, message)! : freezeWorkerDefinition({
      harness, instructions: target.instructions,
      prompt: message, parent: null, executionId: null, ...credentials, model: selection.model, modelDispatch: selection.modelDispatch,
      mailboxEnabled: personalMailboxEnabled(), mailboxScope: { botId: null, workspaceId } })
    if (frozen.model !== selection.model) throw new ActionFailureError('threadModelUnavailable')
    delete frozen.traceContext
    frozen.projectExecution = execution

    const planLimit = await taskMachinePlanLimit(workspaceId)
    if (planLimit === null) throw unavailable()
    if (repositoryKey) {
      const { provider } = await selectTaskProvider(input, false, previous ? 'e2b' : undefined)
      if (provider !== 'e2b') throw unavailable()
      const prior = previous?.definition.taskCompute
      const compute = taskComputeSku(provider, { cloudflare: execution.environment?.defaultMachineSize,
        e2b: prior?.provider === 'e2b' ? prior.size : execution.environment?.e2bMachineSize ?? undefined }, false, planLimit)
      if (!compute || (prior && (prior.size !== compute.size || prior.provider !== compute.provider))) throw unavailable()
      frozen.taskCompute = prior ?? compute
      await admitE2BCompute(client, userId, frozen, compute, planLimit)
    }
    frozen.definitionDigest = workerDefinitionDigest(frozen)
    frozen.executionIdentity = await freezeExecutionIdentity(client, { userId, botId: null, deviceId: repo.deviceId, agentDefinition: frozen }, undefined, workspaceId)
    const runId = randomUUID()
    const trace = captureTraceContext({ runId, threadId, posthogDistinctId: userId })
    if (trace) frozen.traceContext = trace
    await db.insert(agentRuns).values({ id: runId, userId, workspaceId, threadId, issueId: null, botId: null,
      agentId, deviceId: repo.deviceId, deviceRepoId: repo.id, baseBranch: execution.baseBranch,
      prompt: message, promptTaskStart: 0, promptTaskLength: Array.from(message).length, agentDefinition: frozen,
      status: 'queued', origin: 'web', kind: 'implement' })
    if (!previous) await initializeWorkVisibility(client, input, { kind: 'thread', id: runId })
    await bindCloudMachine(client, input, runId, botId, null)
    return { runId }
  }).catch(error => {
    if (error instanceof ComputerError || error instanceof ExecutionIdentityError)
      throw new ActionFailureError('executionPlaceInvalid', undefined, undefined, { cause: error })
    throw error
  })
}
