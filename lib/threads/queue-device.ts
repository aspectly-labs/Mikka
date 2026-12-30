import 'server-only'
import { and, asc, eq, isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { freezeWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget, type WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { byosEnabled } from '../cloud-computer-flag'
import { nativeRunBinding } from '../computer/native-run-binding'
import { db, pool } from '../db'
import { agents, devices } from '../db/schema'
import { localExecutionHarnesses } from '../device-agents'
import { rethrowIdentityFailure, revalidateExecutionIdentity } from '../execution-identity'
import { resolveModelDispatch } from '../model-dispatch'
import { runCredentialSource } from '../run-credential-source'
import { admitStandaloneExecution, preferredThreadHarness, sealStandaloneRun, withStandaloneAdmission } from './queue-admission'
import { deviceThreadRepository, lockDeviceThread } from './queue-device-target'
import type { StandaloneAdmission } from './standalone-input'

async function deviceAgent(client: PoolClient, input: StandaloneAdmission, deviceId: string, agentId?: string) {
  const [device] = await db.select({ harnesses: devices.harnesses }).from(devices).where(and(
    eq(devices.id, deviceId), eq(devices.ownerId, input.userId), eq(devices.kind, 'local'), eq(devices.enabled, true), isNull(devices.removedAt))).for('share')
  if (!device) throw new ActionFailureError('agentNoDevice')
  const installed = localExecutionHarnesses(device.harnesses)
  const rows = await db.select({ id: agents.id, harness: agents.harness, instructions: agents.instructions })
    .from(agents).where(and(eq(agents.userId, input.userId), eq(agents.deviceId, deviceId), agentId ? eq(agents.id, agentId) : undefined))
    .orderBy(asc(agents.createdAt), asc(agents.id)).for('share')
  const available = rows.filter(row => installed.includes(row.harness) && (row.harness === 'codex' || row.harness === 'claude_code'))
  let agent = available.at(0)
  if (!agentId && new Set(available.map(row => row.harness)).size > 1) {
    const harness = await preferredThreadHarness(client, { ownerId: input.userId, workspaceId: input.workspaceId }, input.model?.id)
    agent = available.find(row => row.harness === harness)
  }
  if (!agent || (agent.harness !== 'codex' && agent.harness !== 'claude_code')) throw new ActionFailureError('agentHarnessMissing')
  return { id: agent.id, harness: agent.harness, instructions: agent.instructions, deviceId } as const
}

type Agent = Awaited<ReturnType<typeof deviceAgent>>

async function newWorker(client: PoolClient, input: StandaloneAdmission, agent: Agent) {
  const { userId, workspaceId, botId, model } = input, { harness, deviceId } = agent
  const scope = { ownerId: userId, workspaceId, botId }
  const target = input.selection?.target ?? await resolveModelDispatch(pool, scope, model ? { harness, model: model.id } : null,
    'local', deviceId, { harness, agentId: agent.id, requestedModel: model, skipCatalogueRefresh: true })
  if (target.kind !== 'device' || target.deviceId !== deviceId || target.agentId !== agent.id ||
      target.entry.harness !== harness || !target.model.trim() || target.model === 'auto' ||
      (model && (target.matchedCatalogId ?? target.model) !== model.id)) throw new ActionFailureError('threadModelUnavailable')
  const source = target.entry.source
  const binding = target.subscriptionBindingId && byosEnabled()
    ? await nativeRunBinding(client, userId, agent.id, harness, workspaceId, target.subscriptionBindingId) : null
  if (source.kind === 'subscription' && (!binding || binding.id !== target.subscriptionBindingId ||
      binding.connectionId !== source.connectionId || binding.modelId !== target.model)) throw new ActionFailureError('executionAccountUnavailable')
  const keyId = source.kind === 'api_key' ? source.keyId : undefined
  const dispatch = workerModelDispatchFromTarget(target, { mode: input.selection?.selectionMode ?? (model ? 'picked' : 'preference'), location: 'local' })
  const credential = await runCredentialSource(client, {
    selection: { modelDispatch: dispatch, subscriptionBindingId: target.subscriptionBindingId },
    ownerId: userId, workspaceId, harness, model: target.model, keyId, subscription: binding, localLogin: true,
  })
  if ((keyId && credential.apiKey?.keyId !== keyId) || (binding && credential.subscription?.id !== binding.id) ||
      (!credential.subscription && !credential.apiKey && !credential.credits)) throw new ActionFailureError('executionAccountUnavailable')
  return freezeWorkerDefinition({
    harness, instructions: input.sourceRun?.agentDefinition?.instructions ?? agent.instructions, prompt: input.message, parent: null, executionId: null,
    model: target.model, modelDispatch: dispatch, pinnedDeviceId: deviceId, ...credential,
    agentProfile:input.selection?.agentProfile,policyCeiling:input.sourceRun?.agentDefinition?.policyCeiling,
    readOnly:input.sourceRun?.agentDefinition?.readOnly,
  })
}

async function continueWorker(client: PoolClient, input: StandaloneAdmission, agent: Agent, previous: WorkerDefinitionSnapshot) {
  const { userId, workspaceId, botId } = input
  if (previous.harness !== agent.harness || !previous.model) throw new ActionFailureError('threadCannotContinue')
  if (previous.subscription) {
    const binding = byosEnabled() && await nativeRunBinding(client, userId, agent.id,
      agent.harness, workspaceId, previous.subscription.bindingId)
    const source = previous.modelDispatch?.entry?.source
    if (!binding || binding.id !== previous.subscription.bindingId || binding.modelId !== previous.model ||
        (source && (source.kind !== 'subscription' || source.connectionId !== binding.connectionId)))
      throw new ActionFailureError('executionAccountUnavailable')
  }
  if (previous.apiKey) {
    const { apiKey } = await runCredentialSource(client, {
      ownerId: userId, workspaceId, harness: agent.harness, model: previous.model, keyId: previous.apiKey.keyId,
      selection: previous, subscription: null,
    })
    if (apiKey?.keyId !== previous.apiKey.keyId) throw new ActionFailureError('executionAccountUnavailable')
  }
  const identity = await revalidateExecutionIdentity(client, { userId, botId, deviceId: agent.deviceId, agentDefinition: previous })
  if (identity?.workspaceId !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  return retryWorkerDefinition(previous, input.message)!
}

/** Caller holds the workspace lease through COMMIT and owns replay, continuation links, and notifications. */
export async function queueStandaloneDevice(client: PoolClient, input: StandaloneAdmission): Promise<{ runId: string }> {
  const { machine, message } = input
  if (machine.kind !== 'device' || message.length > 100_000) throw new ActionFailureError('runInvalid')
  const { deviceId, agentId } = machine
  return withStandaloneAdmission(client, input, async () => {
    const source = await lockDeviceThread(input, deviceId)
    if (source && agentId && source.agentId !== agentId) throw new ActionFailureError('threadCannotContinue')
    const chosen=input.selection?.target
    if (source && input.selection && (!input.foremanAttemptId || input.selection.selectionMode !== 'picked' ||
        chosen?.kind !== 'device' || chosen.agentId !== source.agentId || chosen.entry.harness !== source.definition.harness))
      throw new ActionFailureError('threadCannotContinue')
    const agent = await deviceAgent(client, input, deviceId, chosen?.kind==='device'?chosen.agentId:source?.agentId ?? agentId)
    const repo = await deviceThreadRepository(client, input, deviceId, source)
    const execution = await admitStandaloneExecution(input, {
      runtime: 'local', harness: agent.harness, repositoryKey: repo.repositoryKey,
      baseBranch: repo.baseBranch, frozen: source?.execution,
    })
    const definition = source && !input.selection ? await continueWorker(client, input, agent, source.definition) : await newWorker(client, input, agent)
    const runId = await sealStandaloneRun(client, input, {
      agentId: agent.id, deviceId, deviceRepoId: repo.id, definition, execution,
      isContinuation: Boolean(source), freezeIdentity: !source || Boolean(input.selection),
    })
    return { runId }
  }).catch(rethrowIdentityFailure)
}
