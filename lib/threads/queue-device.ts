import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { freezeWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget, type WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { byosEnabled } from '../cloud-computer-flag'
import { nativeRunBinding } from '../computer/native-run-binding'
import { db } from '../db'
import { agents, devices } from '../db/schema'
import { localExecutionHarnesses } from '../device-agents'
import { rethrowIdentityFailure, revalidateExecutionIdentity } from '../execution-identity'
import { runCredentialSource } from '../run-credential-source'
import { admitStandaloneExecution, sealStandaloneRun, withStandaloneAdmission } from './queue-admission'
import { deviceThreadRepository, lockDeviceThread } from './queue-device-target'
import type { StandaloneAdmission } from './standalone-input'

async function deviceAgent(input: StandaloneAdmission, deviceId: string, agentId: string) {
  const [device] = await db.select({ harnesses: devices.harnesses }).from(devices).where(and(
    eq(devices.id, deviceId), eq(devices.ownerId, input.userId), eq(devices.kind, 'local'), eq(devices.enabled, true), isNull(devices.removedAt))).for('share')
  if (!device) throw new ActionFailureError('agentNoDevice')
  const installed = localExecutionHarnesses(device.harnesses)
  const [agent] = await db.select({ id: agents.id, harness: agents.harness, instructions: agents.instructions })
    .from(agents).where(and(eq(agents.userId, input.userId), eq(agents.deviceId, deviceId), eq(agents.id, agentId))).for('share')
  if (!agent || !installed.includes(agent.harness) || (agent.harness !== 'codex' && agent.harness !== 'claude_code' && agent.harness !== 'cursor'))
    throw new ActionFailureError('agentHarnessMissing')
  return { id: agent.id, harness: agent.harness, instructions: agent.instructions, deviceId } as const
}

type Agent = Awaited<ReturnType<typeof deviceAgent>>

async function newWorker(client: PoolClient, input: StandaloneAdmission, agent: Agent, previous?: WorkerDefinitionSnapshot) {
  const { userId, workspaceId, selection } = input, { harness, deviceId } = agent
  const target = selection?.target
  if (target?.kind !== 'device' || target.deviceId !== deviceId || target.agentId !== agent.id ||
      target.entry.harness !== harness || !target.model.trim() || target.model === 'auto')
    throw new ActionFailureError('threadModelUnavailable')
  const source = target.entry.source
  if (harness === 'cursor' && source.kind !== 'local_cli')
    throw new ActionFailureError('executionAccountUnavailable')
  if (source.kind === 'local_cli' && (target.entry.id !== agent.id || target.subscriptionBindingId))
    throw new ActionFailureError('executionAccountUnavailable')
  const binding = target.subscriptionBindingId && byosEnabled()
    ? await nativeRunBinding(client, userId, agent.id, harness, workspaceId, target.subscriptionBindingId) : null
  if (source.kind === 'subscription' && (!binding || binding.id !== target.subscriptionBindingId ||
      binding.connectionId !== source.connectionId || binding.modelId !== target.model)) throw new ActionFailureError('executionAccountUnavailable')
  const keyId = source.kind === 'api_key' ? source.keyId : undefined
  const dispatch = workerModelDispatchFromTarget(target, { mode: 'picked', location: 'local' })
  const credential = await runCredentialSource(client, {
    selection: { modelDispatch: dispatch, subscriptionBindingId: target.subscriptionBindingId },
    ownerId: userId, workspaceId, harness, model: target.model, keyId, subscription: binding,
  })
  if ((keyId && credential.apiKey?.keyId !== keyId) || (binding && credential.subscription?.id !== binding.id) ||
      (source.kind !== 'local_cli' && !credential.subscription && !credential.apiKey && !credential.credits)) throw new ActionFailureError('executionAccountUnavailable')
  return freezeWorkerDefinition({
    harness, instructions: previous?.instructions ?? agent.instructions, prompt: input.message, parent: null, executionId: null,
    model: target.model, modelDispatch: dispatch, pinnedDeviceId: deviceId, ...credential,
    agentProfile: selection?.agentProfile, policyCeiling: previous?.policyCeiling,
    readOnly: input.readOnly || previous?.readOnly,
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
    const chosen = input.selection?.target
    const workerId = source?.agentId ?? (chosen?.kind === 'device' ? chosen.agentId : undefined)
    if (!workerId || (agentId && workerId !== agentId) ||
        (source && chosen && (chosen.kind !== 'device' || chosen.agentId !== workerId || chosen.entry.harness !== source.definition.harness)))
      throw new ActionFailureError('threadCannotContinue')
    const agent = await deviceAgent(input, deviceId, workerId)
    const repo = await deviceThreadRepository(client, input, deviceId, source)
    const execution = await admitStandaloneExecution(input, {
      runtime: 'local', harness: agent.harness, repositoryKey: repo.repositoryKey,
      baseBranch: repo.baseBranch, frozen: source?.execution,
    })
    const definition = source && !input.selection ? await continueWorker(client, input, agent, source.definition) : await newWorker(client, input, agent, source?.definition)
    const runId = await sealStandaloneRun(client, input, {
      agentId: agent.id, deviceId, deviceRepoId: repo.id, definition, execution,
      isContinuation: Boolean(source), freezeIdentity: !source || Boolean(input.selection),
    })
    return { runId }
  }).catch(rethrowIdentityFailure)
}
