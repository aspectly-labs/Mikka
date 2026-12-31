import type { PoolClient } from 'pg'
import { workerSubscriptionMatches, type WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { nativeRunBinding } from '../computer/native-run-binding'
import { sameModelSource, type EntrySource } from '../model-order-plan'
import { hasNativeExecutionAccount } from './profile-native-session'

/** The chat Bot and cloud runtime Bot may differ, within the same owned workspace. */
export async function factoryRunBotMatches(tx: Pick<PoolClient, 'query'>, task: { userId: string; botId?: string | null }, run: { id: string; botId: string | null }) {
  if (run.botId === task.botId) return true
  if (!task.botId || !run.botId) return false
  const { rowCount } = await tx.query(`SELECT 1 FROM computer_run_bindings b JOIN bots source ON source.id=$2 AND source."ownerId"=b."ownerId" AND source."workspaceId"=b."workspaceId"
    WHERE b."runId"=$1 AND b."ownerId"=$3 AND b."botId"=$4`, [run.id, task.botId, task.userId, run.botId])
  return rowCount === 1
}

type StageRun = { agentId: string; agentDefinition: WorkerDefinitionSnapshot | null }
type StageScope = { userId: string; workspaceId?: string | null }
type NativeBinding = Awaited<ReturnType<typeof nativeRunBinding>>

/** A binding belongs to a particular Agent and model. On a different
 * machine both bindings must still authorize the same connection revision. */
async function stageAccount(tx: Pick<PoolClient, 'query'>, task: StageScope, run: StageRun, prior?: NativeBinding) {
  const definition = run.agentDefinition
  if (!definition) return null
  const { apiKey, subscription, credits, executionIdentity, modelDispatch, agentProfile } = definition
  if (!apiKey && !subscription && !credits && !modelDispatch?.entry && !agentProfile &&
      definition.modelSource === 'native-default') return null
  if (!hasNativeExecutionAccount(definition)) return
  let source: EntrySource
  let binding: NativeBinding = null
  if (subscription) {
    if (!task.workspaceId) return
    binding = prior?.id === subscription.bindingId && prior.consumerId === run.agentId ? prior :
      await nativeRunBinding(tx, task.userId, run.agentId, definition.harness, task.workspaceId, subscription.bindingId)
    if (!binding || !workerSubscriptionMatches(definition, binding)) return
    if (executionIdentity && executionIdentity.resourceBindings.find(resource =>
      resource.kind === 'subscription' && resource.id === subscription.bindingId)?.revision !== String(binding.connectionRevision)) return
    source = { kind: 'subscription', connectionId: binding.connectionId }
  } else if (definition.modelSource === 'local_cli') {
    if (modelDispatch?.entry?.id !== run.agentId) return
    source = { kind: 'local_cli' }
  } else source = apiKey ? { kind: 'api_key', keyId: apiKey.keyId } : { kind: 'credits' }
  if (definition.modelSource !== source.kind ||
      (modelDispatch?.entry && !sameModelSource(modelDispatch.entry.source, source)) ||
      (agentProfile && !sameModelSource(agentProfile.targetEntry.source, source))) return
  return { source, binding }
}

export async function factoryStageAccountMatches(tx: Pick<PoolClient, 'query'>, task: StageScope, prior: StageRun, next: StageRun) {
  const before = await stageAccount(tx, task, prior)
  const after = await stageAccount(tx, task, next, before?.binding)
  // Unattributed runs confer no account. Claim still requires an explicit source.
  if (before === null) return after === null
  if (before?.source.kind === 'local_cli' && (prior.agentId !== next.agentId ||
      prior.agentDefinition?.pinnedDeviceId !== next.agentDefinition?.pinnedDeviceId)) return false
  return !!before && !!after && before.binding?.connectionRevision === after.binding?.connectionRevision &&
    sameModelSource(before.source, after.source)
}
