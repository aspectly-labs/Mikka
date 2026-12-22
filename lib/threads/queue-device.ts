import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { freezeWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget, type WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { workerDefinitionDigest } from '../agent-kit/worker-digest'
import { byosEnabled } from '../cloud-computer-flag'
import { nativeRunBinding } from '../computer/native-run-binding'
import { db, pool, withDatabaseClient } from '../db'
import { agentRuns, agents, devices } from '../db/schema'
import { localExecutionHarnesses } from '../device-agents'
import { ExecutionIdentityError, freezeExecutionIdentity, revalidateExecutionIdentity } from '../execution-identity'
import { resolveModelDispatch } from '../model-dispatch'
import { orderCandidates, readOrder } from '../model-order'
import { assertFrozenProjectExecution, assertProjectExecutionTarget, requireProjectResourceLease, withProjectExecution } from '../project-resources/store'
import { runCredentialSource } from '../run-credential-source'
import { initializeWorkVisibility } from '../settings/work-creation'
import { withRequestedEffort } from '../task-run-settings'
import { captureTraceContext } from '../tracing/context'
import { threadModelHarness } from '../model-order-plan'
import { deviceThreadRepository, lockDeviceThread } from './queue-device-target'
import { StandaloneModelNotOffered, StandaloneReviewModelUnconfirmed, type StandaloneAdmission } from './standalone-input'

async function deviceAgent(client: PoolClient, input: StandaloneAdmission, deviceId: string, agentId?: string) {
  const [device] = await db.select({ harnesses: devices.harnesses }).from(devices).where(and(
    eq(devices.id, deviceId), eq(devices.ownerId, input.userId), eq(devices.kind, 'local'),
    eq(devices.enabled, true), isNull(devices.removedAt),
  )).for('share')
  if (!device) throw new ActionFailureError('agentNoDevice')
  const installed = localExecutionHarnesses(device.harnesses)
  const rows = await db.select({ id: agents.id, harness: agents.harness, instructions: agents.instructions })
    .from(agents).where(and(eq(agents.userId, input.userId), eq(agents.deviceId, deviceId),
      agentId ? eq(agents.id, agentId) : undefined)).orderBy(asc(agents.createdAt), asc(agents.id)).for('share')
  const available = rows.filter(row => installed.includes(row.harness) && (row.harness === 'codex' || row.harness === 'claude_code'))
  let agent = available.at(0)
  if (!agentId && new Set(available.map(row => row.harness)).size > 1) {
    const scope = { ownerId: input.userId, workspaceId: input.workspaceId, botId: input.botId ?? null }
    const candidates = input.model ? await orderCandidates(client, scope) : undefined
    const order = await readOrder(client, scope, candidates)
    const harness = threadModelHarness(order, input.model?.id, candidates)
    agent = available.find(row => row.harness === harness)
  }
  if (!agent || (agent.harness !== 'codex' && agent.harness !== 'claude_code')) throw new ActionFailureError('agentHarnessMissing')
  return { id: agent.id, harness: agent.harness, instructions: agent.instructions, deviceId } as const
}

type Agent = Awaited<ReturnType<typeof deviceAgent>>

async function newWorker(client: PoolClient, input: StandaloneAdmission, agent: Agent) {
  const { userId, workspaceId, model } = input
  const { harness, deviceId } = agent
  const scope = { ownerId: userId, workspaceId, botId: input.botId ?? null }
  const target = await resolveModelDispatch(pool, scope, model ? { harness, model: model.id } : null,
    'local', deviceId, { harness, agentId: agent.id, skipCatalogueRefresh: true,
      ...(input.review && model ? { confirmExplicitCatalogueRefusal: true, reviewKey: input.reviewKey } : {}) })
  if (target.kind === 'none' && target.catalogueRefusal === 'unconfirmed') throw new StandaloneReviewModelUnconfirmed()
  if (target.kind === 'none' && target.catalogueRefusal) throw new StandaloneModelNotOffered()
  if (target.kind !== 'device' || target.deviceId !== deviceId || target.agentId !== agent.id ||
      target.entry.harness !== harness || !target.model.trim() || target.model === 'auto' ||
      (model && target.model !== model.id && !(input.review && target.entry.source.kind === 'api_key'))) throw new ActionFailureError('threadModelUnavailable')
  const source = target.entry.source
  const binding = target.subscriptionBindingId && byosEnabled()
    ? await nativeRunBinding(client, userId, agent.id, harness, workspaceId, target.subscriptionBindingId) : null
  if (source.kind === 'subscription' && (!binding || binding.id !== target.subscriptionBindingId ||
      binding.connectionId !== source.connectionId || binding.modelId !== target.model)) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  const keyId = source.kind === 'api_key' ? source.keyId : undefined
  // A review's selected credits route never implicitly changes to a key
  // that was not evaluated by native model health.
  const credential = input.review && model && source.kind === 'credits'
    ? { subscription: null, apiKey: undefined, credits: { model: target.model } }
    : await runCredentialSource(client, {
      ...scope, harness, model: target.model, keyId, botWorkspaceId: input.botId ? workspaceId : null,
      choiceWorkspaceId: workspaceId, subscription: binding, localLogin: true,
    })
  if (input.review && model && keyId && (credential.apiKey?.keyId !== keyId || credential.apiKey.model !== target.model)) {
    throw new StandaloneReviewModelUnconfirmed()
  }
  if ((keyId && credential.apiKey?.keyId !== keyId) || (binding && credential.subscription?.id !== binding.id) ||
      (!credential.subscription && !credential.apiKey && !credential.credits)) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  const dispatch = workerModelDispatchFromTarget(target, { mode: model ? 'picked' : 'preference', location: 'local' })
  return freezeWorkerDefinition({
    harness, instructions: agent.instructions, prompt: input.message, parent: null, executionId: null,
    model: target.model, modelDispatch: withRequestedEffort(dispatch, { model }, target.model), pinnedDeviceId: deviceId,
    ...credential,
  })
}

async function continueWorker(client: PoolClient, input: StandaloneAdmission, agent: Agent, previous: WorkerDefinitionSnapshot) {
  const { userId, workspaceId } = input
  if (previous.harness !== agent.harness || !previous.model || (input.model && input.model.id !== previous.model)) {
    throw new ActionFailureError('threadCannotContinue')
  }
  if (previous.subscription && (!byosEnabled() || !await nativeRunBinding(client, userId, agent.id,
    agent.harness, workspaceId, previous.subscription.bindingId))) throw new ActionFailureError('executionAccountUnavailable')
  const identity = await revalidateExecutionIdentity(client, {
    userId, botId: input.botId ?? null, deviceId: agent.deviceId, agentDefinition: previous,
  })
  if (!identity || identity.workspaceId !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const definition = retryWorkerDefinition(previous, input.message)!
  delete definition.traceContext
  return definition
}

/** The caller holds the workspace lease through COMMIT and owns replay,
 * continuation links and post-commit notifications. */
export async function queueStandaloneDevice(client: PoolClient, input: StandaloneAdmission): Promise<{ runId: string }> {
  const { userId, workspaceId, threadId, environmentId, machine, message } = input
  if (machine.kind !== 'device' || !message.trim() || message.length > 100_000) throw new ActionFailureError('runInvalid')
  requireProjectResourceLease(userId, workspaceId)
  const { deviceId, agentId } = machine
  return withDatabaseClient(client, async () => {
    const source = await lockDeviceThread(input, deviceId)
    if (source && agentId && source.agentId !== agentId) throw new ActionFailureError('threadCannotContinue')
    const agent = await deviceAgent(client, input, deviceId, source?.agentId ?? agentId)
    const repo = await deviceThreadRepository(client, input, deviceId, source)
    const target = { userId, workspaceId, runtime: 'local' as const, harness: agent.harness, repositoryKey: repo.repositoryKey }
    return withProjectExecution({
      ...target, issueId: null, botId: input.botId ?? null, environmentId, baseBranch: repo.baseBranch, frozenCheckout: Boolean(source),
    }, async admitted => {
      assertProjectExecutionTarget(admitted, target)
      if (source) assertFrozenProjectExecution(source.execution, admitted)
      const definition = source ? await continueWorker(client, input, agent, source.definition) : await newWorker(client, input, agent)
      if (input.review || input.readOnly) definition.readOnly = true
      definition.projectExecution = source?.execution ?? admitted
      definition.definitionDigest = workerDefinitionDigest(definition)
      if (!source) {
        definition.executionIdentity = await freezeExecutionIdentity(client,
          { userId, botId: input.botId ?? null, deviceId, agentDefinition: definition }, undefined, workspaceId)
      }
      if (definition.executionIdentity?.workspaceId !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
      const runId = randomUUID()
      const trace = captureTraceContext({ runId, threadId, posthogDistinctId: userId })
      if (trace) definition.traceContext = trace
      await db.insert(agentRuns).values({
        id: runId, userId, workspaceId, threadId, issueId: null, botId: input.botId ?? null, agentId: agent.id,
        deviceId, deviceRepoId: repo.id, status: 'queued', kind: input.review ? 'acceptance' : 'implement', origin: 'web',
        baseBranch: admitted.baseBranch, agentDefinition: definition, prompt: message,
        promptTaskStart: 0, promptTaskLength: Array.from(message).length,
      })
      if (!source && !input.review) await initializeWorkVisibility(client, { userId, workspaceId }, { kind: 'thread', id: runId })
      return { runId }
    }, true)
  }).catch(error => {
    if (error instanceof ExecutionIdentityError) throw new ActionFailureError('executionAccountUnavailable', undefined, undefined, { cause: error })
    throw error
  })
}
