import 'server-only'
import { pool } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import { agentRuns } from '@/lib/db/schema'
import { apiKeyWorkerDefinition, retryWorkerDefinition, type WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { runBlockedEvent } from '@/lib/coordinator-events'
import { freezeExecutionIdentity, revalidateExecutionIdentity } from './execution-identity'
import type { ProjectExecutionRefusal } from './project-resources/run-lease'
import type { RunApiKey } from '@/lib/run-credential-source'

type Run = typeof agentRuns.$inferSelect

/** The continuation's definition: on the key, or (null key) on the run's own credential. */
export async function continuationDefinition(
  run: Run,
  prompt: string,
  key: RunApiKey | null,
  queued?: Run,
  creditsModel?: string,
): Promise<WorkerDefinitionSnapshot | null> {
  if (!run.workspaceId || (queued && queued.workspaceId !== run.workspaceId)) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  const snapshot = run.agentDefinition!
  await revalidateExecutionIdentity(pool, run)
  const definition = key ? apiKeyWorkerDefinition(snapshot, prompt, key) : retryWorkerDefinition(snapshot, prompt)
  if (!definition) return null

  // #2938 (5): a credits continuation runs the chosen LiteLLM model on Mikka 额度.
  if (creditsModel) {
    definition.model = creditsModel
    definition.modelSource = 'credits'
    definition.modelDispatch = { mode: 'picked' }
    definition.cliModelSelection = 'explicit'
    definition.credits = { model: creditsModel }
    delete definition.subscription
    delete definition.apiKey
    definition.definitionDigest = workerDefinitionDigest(definition)
  }
  // Cloud continuations are queued on the Bot's parent device before a new child is provisioned.
  // Copy standing instructions from the source, but retain the new host-admitted placement.
  if (queued) {
    delete definition.repositoryAdmission
    if (queued.agentDefinition?.repositoryAdmission) {
      definition.repositoryAdmission = structuredClone(queued.agentDefinition.repositoryAdmission)
    }
    delete definition.taskCompute
    delete definition.taskMachine
    if (queued.agentDefinition?.taskCompute) {
      definition.taskCompute = structuredClone(queued.agentDefinition.taskCompute)
    }
    if (queued.agentDefinition?.taskMachine) {
      definition.taskMachine = structuredClone(queued.agentDefinition.taskMachine)
    }
    if (definition.allowLocalRecovery && !queued.agentDefinition?.allowLocalRecovery) {
      delete definition.allowLocalRecovery
    }
    definition.definitionDigest = workerDefinitionDigest(definition)
  }
  definition.executionIdentity = await freezeExecutionIdentity(
    pool,
    { ...(queued ?? run), agentDefinition: definition },
    undefined,
    run.workspaceId,
  )
  const current = definition.executionIdentity
  if (current.workspaceId !== run.workspaceId) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  if (
    snapshot.executionIdentity && (
      current.requester !== snapshot.executionIdentity.requester
      || current.executionPrincipal !== snapshot.executionIdentity.executionPrincipal
      || current.outputOwner !== snapshot.executionIdentity.outputOwner
      || current.botId !== snapshot.executionIdentity.botId
      || current.botOwner !== snapshot.executionIdentity.botOwner
      || current.workspaceId !== snapshot.executionIdentity.workspaceId
    )
  ) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  return definition
}

/** Coordinator event emitted when withdrawn project resources refuse a quota continuation. */
export function buildQuotaResourcesBlockedEvent(
  run: Run,
  reasonCode: ProjectExecutionRefusal,
  resetsAt: string | null,
) {
  const event = runBlockedEvent(
    run,
    `Quota continuation requires unchanged, currently authorized project resources (${reasonCode}). No continuation was created; review the project configuration before retrying.`,
  )
  return {
    ...event,
    dedupeKey: `quota_resources_blocked:${run.id}`,
    payload: { ...event.payload, reasonCode, resetsAt },
  }
}
