import type { PoolClient } from 'pg'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { workerSubscriptionMatches, type WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { nativeRunBinding } from '../computer/native-run-binding'
import { sameExecutionTarget } from '../execution-identity'
import { sameModelSource, type EntrySource } from '../model-order-plan'
import { factoryEventId } from './event-id'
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
type StageExecutionRun = {
  id: string; agentId: string | null; deviceId: string | null; deviceRepoId: string | null
  continuesRunId?: string | null; agentDefinition: WorkerDefinitionSnapshot | null
}
type StageScope = { userId: string; workspaceId?: string | null }
type StageExecutionTask = { id: string; userId: string; stage: string; sourceEventId: string }
type NativeBinding = Awaited<ReturnType<typeof nativeRunBinding>>

/** A repeated attempt stays on the admitted execution target. Only a
 * ledger-recorded repository selection switch on execute may change the
 * checkout on that same device, Agent, and runtime. */
export async function factoryStageExecutionMatches(
  tx: Pick<PoolClient, 'query'>,
  task: StageExecutionTask,
  attemptId: string,
  prior: StageExecutionRun,
  next: StageExecutionRun,
): Promise<boolean> {
  if (sameExecutionTarget(prior, next)) return true
  if (task.stage !== 'execute' || !next.deviceRepoId || next.continuesRunId !== prior.id) return false
  if (!sameExecutionTarget(prior, { ...next, deviceRepoId: prior.deviceRepoId })) return false
  const switchEventId = factoryEventId('repository-selection', prior.id)
  const retryEventId = factoryEventId('repository-selection-retry', prior.id)
  const { rows: [receipt] } = await tx.query<{ target: string | null }>(
    `SELECT s.request->'change'->'output'->'repositorySelection'->>'target' AS target
     FROM factory_events s
     JOIN factory_events r ON r."taskId"=s."taskId" AND r."eventId"=$3
     WHERE s."taskId"=$1 AND s."eventId"=$2
       AND s.request->'change'->>'action'='finish'
       AND s.request->'change'->'output'->'repositorySelection'->>'previousRunId'=$4
       AND s.result->'task'->>'sourceEventId'=$6
       AND r.request->'change'->>'action'='retry'
       AND r.result->'task'->>'attemptId'=$5
       AND r.result->'task'->>'sourceEventId'=$6
     FOR SHARE OF s,r`,
    [task.id, switchEventId, retryEventId, prior.id, attemptId, task.sourceEventId],
  )
  const target = receipt?.target
  if (!target?.startsWith('v2/github.com/')) return false
  const { rows: [repo] } = await tx.query<{ repoPath: string; remoteUrl: string | null }>(
    'SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2 AND "deviceId"=$3 FOR SHARE',
    [next.deviceRepoId, task.userId, next.deviceId],
  )
  return Boolean(repo && repo.repoPath === target && repositoryBindingMatches(target, repo.remoteUrl))
}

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
