import 'server-only'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { db, pool } from '@/lib/db'
import { agentRuns, deviceRepos, devices, threads } from '@/lib/db/schema'
import { workspaceEnvironments } from '@/lib/db/workspace-schema'
import { freezeWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget } from '@/lib/agent-kit/worker'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { executionIdentitySchema, ExecutionIdentityError, revalidateExecutionIdentity } from '@/lib/execution-identity'
import { ActionFailureError } from '@/lib/action-error'
import { personalMailboxEnabled } from '@/lib/personal-mailbox-config'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { ensureBotTaskRuntime } from '@/lib/computer/task-runtime'
import { ensureRecordedBotHarnessRuntime } from '@/lib/computer/bot-runtime-records'
import { cloudTaskTarget } from '@/lib/computer/cloud-task-target'
import { admitE2BCompute, bindCloudMachine } from '@/lib/computer/queue-run'
import { cloudRunCredentials } from '@/lib/computer/dispatch-runtime'
import { threadRunModel, type RunModel } from '@/lib/computer/run-model'
import { ComputerError } from '@/lib/computer/store'
import { cloudReady } from '@/lib/rule-dispatch'
import { bindAgentToConnection, resolveModelDispatch } from '@/lib/model-dispatch'
import { selectTaskProvider, taskComputeSku, taskMachinePlanLimit } from '@/lib/cloud-computer/task-provider-admission'
import { projectRepositoryKey } from '@/lib/project-resources/contracts'
import { repositorySeed } from '@/lib/project-resources/environment-snapshot-contract'
import { environmentRepositoryRows, withProjectResourceLease } from '@/lib/project-resources/store'
import { admitStandaloneExecution, preferredThreadHarness, sealStandaloneRun, withStandaloneAdmission } from './queue-admission'
import type { StandaloneAdmission } from './standalone-input'

const unavailable = () => new ActionFailureError('executionPlaceInvalid')

// Replacing a revoked account does not require access to the old model.
// All other authorities must match the newly verified execution identity.
function standingIdentity(value: unknown) {
  const parsed = executionIdentitySchema.safeParse(value)
  if (!parsed.success) throw new ActionFailureError('threadCannotContinue')
  const { billingAccount, resourceBindings, ...scope } = parsed.data
  return { ...scope, runtime: billingAccount.runtime,
    resources: resourceBindings.filter(resource => resource.kind !== 'subscription' && resource.kind !== 'api_key') }
}

async function initialRepository(input: StandaloneAdmission) {
  if (input.repositoryKey !== undefined) {
    const selected = projectRepositoryKey.safeParse(input.repositoryKey)
    if (!selected.success) throw new ActionFailureError('repoPathInvalid')
    return selected.data
  }
  return withProjectResourceLease(input.userId, input.workspaceId, async tx => {
    const [row] = await tx.select({ configuration: workspaceEnvironments.configuration, repositories: workspaceEnvironments.repositories })
      .from(workspaceEnvironments).where(and(
        eq(workspaceEnvironments.id, input.environmentId), eq(workspaceEnvironments.workspaceId, input.workspaceId),
        isNull(workspaceEnvironments.archivedAt),
        or(eq(workspaceEnvironments.scope, 'workspace'), eq(workspaceEnvironments.ownerId, input.userId))))
    if (!row) throw new ActionFailureError('projectEnvironmentUnavailable')
    const repos = environmentRepositoryRows(row)
    return repos.find(repo => repo.primary)?.key ?? repos.find(repo => repo.clone === 'start')?.key ?? null
  }, true)
}

async function initialModel(client: PoolClient, input: StandaloneAdmission, repositoryKey: string | null) {
  const scope = { ownerId: input.userId, workspaceId: input.workspaceId, botId: input.botId }
  const model = input.model?.id
  const asked = model ? { harness: await preferredThreadHarness(client, scope, model), model } : null
  const target = input.selection?.target ?? await resolveModelDispatch(pool, scope, asked, 'cloud', undefined, {
    cloudPurpose: repositoryKey ? 'task' : 'desktop', requestedModel: input.model, skipCatalogueRefresh: true, probeQuota: false,
  })
  if (target.kind !== 'cloud' || (model && (target.matchedCatalogId ?? target.model) !== model)) throw new ActionFailureError('threadModelUnavailable')
  const dispatch = workerModelDispatchFromTarget(target, { mode: input.selection?.selectionMode ?? (asked ? 'picked' : 'preference'), location: 'cloud' })
  return {
    harness: target.harness,
    async select(agentId: string): Promise<RunModel> {
      const source = target.entry.source
      const selection: RunModel = { model: target.model, modelDispatch: dispatch, agentProfile:input.selection?.agentProfile }
      if (source.kind === 'api_key') selection.apiKeyId = source.keyId
      if (source.kind === 'subscription') selection.subscriptionBindingId = await bindAgentToConnection(
        client, scope, agentId, target.harness, source.connectionId, target.model)
      return selection
    },
  }
}

async function lockedSource(client: PoolClient, input: StandaloneAdmission, sourceId: string) {
  const [record] = await db.select({ run: agentRuns, repo: deviceRepos }).from(agentRuns)
    .innerJoin(devices, and(eq(devices.id, agentRuns.deviceId), eq(devices.ownerId, agentRuns.userId), eq(devices.kind, 'cloud'), eq(devices.enabled, true)))
    .innerJoin(deviceRepos, and(eq(deviceRepos.id, agentRuns.deviceRepoId), eq(deviceRepos.deviceId, devices.id), eq(deviceRepos.userId, agentRuns.userId)))
    .where(and(eq(agentRuns.id, sourceId), eq(agentRuns.userId, input.userId), eq(agentRuns.workspaceId, input.workspaceId),
      eq(agentRuns.threadId, input.threadId), isNull(agentRuns.issueId),
      eq(agentRuns.botId, input.botId), isNull(agentRuns.deletedAt),
      isNull(agentRuns.parentRunId), isNull(agentRuns.threadReplacedBy), eq(agentRuns.kind, 'implement'), eq(agentRuns.origin, 'web'),
      inArray(agentRuns.status, ['succeeded', 'failed', 'stopped', 'cancelled']))).for('share')
  const { run, repo } = record ?? {}
  const definition = run?.agentDefinition, snapshot = definition?.projectExecution
  if (!run || !repo || !definition || !snapshot || definition.repositoryAdmission || snapshot.environment?.id !== input.environmentId ||
    (input.repositoryKey !== undefined && input.repositoryKey !== snapshot.repositoryKey) ||
    snapshot.baseBranch !== run.baseBranch || definition.taskMachine ||
    (repo.remoteUrl ? !repositoryBindingMatches(repo.repoPath, repo.remoteUrl) || repo.repoPath !== snapshot.repositoryKey
      : snapshot.repositoryKey !== null || repo.localPath !== null || repo.repoPath !== `thread:${input.threadId}`))
    throw new ActionFailureError('threadCannotContinue')
  const { canReuseStandaloneMachine } = await import('@/lib/cloud-computer/thread-machines')
  if (!await canReuseStandaloneMachine(client, input, sourceId, 'followup', input.foremanAttemptId))
    throw new ActionFailureError('threadCannotContinue')
  if (input.selection) {
    if (!input.foremanAttemptId || input.selection.selectionMode !== 'picked' || input.selection.target.kind !== 'cloud' ||
        input.selection.target.harness !== definition.harness) throw new ActionFailureError('threadCannotContinue')
  } else if ((await revalidateExecutionIdentity(client, run))?.workspaceId !== input.workspaceId)
    throw new ActionFailureError('executionAccountUnavailable')
  return { run, repo, definition, snapshot }
}

async function firstCheckout(client: PoolClient, input: StandaloneAdmission, deviceId: string, key: string | null) {
  if (key) {
    if (!key.startsWith('v2/github.com/')) throw new ActionFailureError('projectRepositoryDenied')
    const { remote } = repositorySeed(key)
    if (!repositoryBindingMatches(key, remote)) throw new ActionFailureError('projectRepositoryDenied')
    return ensureDeviceRepository(input.userId, deviceId, remote, client)
  }
  const [repo] = await db.insert(deviceRepos).values({ id: randomUUID(), deviceId, userId: input.userId, repoPath: `thread:${input.threadId}` }).returning()
  if (!repo) throw unavailable()
  return repo
}

/** Caller owns workspace lease, APP transaction, thread creation, continuation link, and first-use Coordinator bootstrap. */
export async function queueStandaloneCloud(client: PoolClient, input: StandaloneAdmission): Promise<{ runId: string }> {
  const { userId, workspaceId, threadId, botId, message } = input
  if (input.machine.kind !== 'cloud' || input.machine.provider === 'cloudflare') throw unavailable()
  return withStandaloneAdmission(client, input, async () => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${workspaceId}`])
    const [thread] = await db.select({ environmentId: threads.environmentId }).from(threads).where(and(
      eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId), eq(threads.kind, 'work'),
      eq(threads.botId, botId), isNull(threads.issueId), isNull(threads.archivedAt))).for('update')
    if (!thread || thread.environmentId !== input.environmentId) throw new ActionFailureError('threadCannotContinue')

    const previous = input.sourceRun ? await lockedSource(client, input, input.sourceRun.id) : null
    const [conflict] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.threadId, threadId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
      previous ? inArray(agentRuns.status, UNFINISHED_RUN_STATUSES) : undefined)).limit(1)
    if (conflict) throw new ActionFailureError('runAlreadyActive', { runId: conflict.id })
    const repositoryKey = previous ? previous.snapshot.repositoryKey : await initialRepository(input)
    const initial = previous && !input.selection ? null : await initialModel(client, input, repositoryKey)
    const harness = initial?.harness ?? previous?.definition.harness
    if ((harness !== 'codex' && harness !== 'claude_code') || !await cloudReady(client, { ownerId: userId, workspaceId, botId, harness })) throw unavailable()

    if (!previous) await ensureBotTaskRuntime(pool, input, botId, client)
    const runtime = await ensureRecordedBotHarnessRuntime(client, input, botId, harness, { freshTask: true })
    if (!runtime || (previous && previous.run.agentId !== runtime.agentId)) throw unavailable()
    const repo = previous?.repo ?? await firstCheckout(client, input, runtime.deviceId, repositoryKey)
    const target = previous && repositoryKey ? previous.definition
      : await cloudTaskTarget(client, input, { botId, agentId: runtime.agentId, deviceRepoId: repositoryKey ? repo.id : runtime.repoId })
    if (!target || target.harness !== harness) throw unavailable()

    const selection = initial ? await initial.select(runtime.agentId) : threadRunModel(previous?.definition)
    if (!selection?.model || selection.model === 'auto') throw new ActionFailureError('threadModelUnavailable')
    const execution = await admitStandaloneExecution(input, {
      runtime: 'cloud', harness, repositoryKey, targetRepositoryKey: repo.remoteUrl ? repo.repoPath : null,
      baseBranch: previous ? previous.run.baseBranch : repo.baseBranch, frozen: previous?.snapshot,
    })
    const credentials = await cloudRunCredentials(client, input, { agentId: runtime.agentId, ...selection }, harness, selection.model)
      .catch(error => {
        if (error instanceof ComputerError)
          throw new ActionFailureError(previous && !initial ? 'executionAccountUnavailable' : 'threadModelUnavailable', undefined, undefined, { cause: error })
        throw error
      })
    if ((selection.subscriptionBindingId && credentials.subscription?.id !== selection.subscriptionBindingId) ||
      (previous && !initial && (credentials.subscription?.id !== previous.definition.subscription?.bindingId ||
        credentials.apiKey?.keyId !== previous.definition.apiKey?.keyId || credentials.credits?.model !== previous.definition.credits?.model)))
      throw new ActionFailureError('executionAccountUnavailable')
    const frozen = previous && !initial ? retryWorkerDefinition(previous.definition, message)! : freezeWorkerDefinition({
      harness, instructions: previous?.definition.instructions ?? target.instructions, prompt: message, parent: null, executionId: null, ...credentials,
      model: selection.model, modelDispatch: selection.modelDispatch, agentProfile:selection.agentProfile,
      policyCeiling:previous?.definition.policyCeiling,readOnly:previous?.definition.readOnly,
      mailboxEnabled: personalMailboxEnabled(), mailboxScope: { botId: input.botId, workspaceId },
    })
    if (frozen.model !== selection.model) throw new ActionFailureError('threadModelUnavailable')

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
    const runId = await sealStandaloneRun(client, input, {
      agentId: runtime.agentId, deviceId: repo.deviceId, deviceRepoId: repo.id, definition: frozen, execution,
      isContinuation: Boolean(previous), freezeIdentity: true,
    })
    if (previous && initial &&
        !isDeepStrictEqual(standingIdentity(previous.definition.executionIdentity), standingIdentity(frozen.executionIdentity)))
      throw new ActionFailureError('threadCannotContinue')
    await bindCloudMachine(client, input, runId, botId, null)
    return { runId }
  }).catch(error => {
    if (error instanceof ExecutionIdentityError)
      throw new ActionFailureError('executionAccountUnavailable', undefined, undefined, { cause: error })
    if (error instanceof ComputerError)
      throw new ActionFailureError('executionPlaceInvalid', undefined, undefined, { cause: error })
    throw error
  })
}
