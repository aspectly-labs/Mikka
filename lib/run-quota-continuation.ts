import 'server-only'
import { pool } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import { apiKeyWorkerDefinition, retryWorkerDefinition, workerModelDispatchFromTarget, type WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { runBlockedEvent } from '@/lib/coordinator-events'
import { freezeExecutionIdentity, revalidateExecutionIdentity } from './execution-identity'
import type { ProjectExecutionRefusal } from './project-resources/run-lease'
import type { PoolClient } from 'pg'
import type { CatalogModel } from './model-catalog'
import type { OrderHarness } from './model-order-plan'
import { creditsCapabilities } from './model-capabilities-server'
import { hostedModelEnabled } from './enabled-models'
import type { RunApiKey } from '@/lib/run-credential-source'

type Run = typeof agentRuns.$inferSelect

export type QuotaChoice = RunApiKey | { credits: CatalogModel | undefined } | null

/** The Gateway offer is read before taking APP locks. Bind it only to the
 * locked source and its owner's current setting, after replay detection. */
export async function quotaTarget(query: Pick<PoolClient, 'query'>, run: Run, { harness, workspaceId }: { harness: OrderHarness; workspaceId: string }, choice: QuotaChoice) {
  if (!choice || 'keyId' in choice) return choice
  const offer = choice.credits, profile = run.agentDefinition?.agentProfile
  if (!offer || !await hostedModelEnabled(query, run.userId, 'share') ||
      (profile?.effort && !creditsCapabilities(offer).efforts.includes(profile.effort))) throw new ActionFailureError('executionModelUnknown')
  const model = offer.id
  const entry = { id: `credits:${harness}:${model}`, harness, model, source: { kind: 'credits' as const } }
  const modelDispatch = workerModelDispatchFromTarget({ entry }, { mode: 'picked', location: run.agentDefinition?.modelDispatch?.location })
  const agentProfile = profile && { ...profile, targetEntry: entry }
  if (agentProfile) {
    if (!run.issueId) throw new ActionFailureError('runInvalid')
    const { assertProfileSelection } = await import('./factory/agent-profile')
    await assertProfileSelection(query, { ownerId: run.userId, workspaceId }, agentProfile)
  }
  return { model, modelDispatch, agentProfile }
}
export type QuotaTarget = Awaited<ReturnType<typeof quotaTarget>>

/** Keep the parent's policy, replacing only the authorized route and placement. */
export async function continuationDefinition(
  run: Run,
  prompt: string,
  target: QuotaTarget,
  queued?: Run,
): Promise<WorkerDefinitionSnapshot | null> {
  if (!run.workspaceId || (queued && queued.workspaceId !== run.workspaceId)) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  const snapshot = run.agentDefinition!
  const prior = await revalidateExecutionIdentity(pool, run)
  let definition = target && 'keyId' in target ? apiKeyWorkerDefinition(snapshot, prompt, target) : retryWorkerDefinition(snapshot, prompt)
  if (!definition) return null
  if (target && 'modelDispatch' in target) {
    const { subscription: _binding, apiKey: _key, profileOriginRunId: _origin, ...standing } = definition
    definition = { ...standing, ...target, modelSource: 'credits', cliModelSelection: 'explicit', credits: { model: target.model } }
  }

  // Cloud continuations are queued on the Bot's parent device before a new child is provisioned.
  // Copy standing instructions from the source, but retain the new host-admitted placement.
  if (queued) {
    const placement = queued.agentDefinition
    definition.repositoryAdmission = placement?.repositoryAdmission
    definition.taskCompute = placement?.taskCompute
    definition.taskMachine = placement?.taskMachine
    if (!placement?.allowLocalRecovery) delete definition.allowLocalRecovery
  }
  if (queued || target && 'modelDispatch' in target) definition.definitionDigest = workerDefinitionDigest(definition)
  const current = await freezeExecutionIdentity(pool, { ...(queued ?? run), agentDefinition: definition }, undefined, run.workspaceId)
  const authority = ['requester', 'executionPrincipal', 'outputOwner', 'botId', 'botOwner', 'workspaceId'] as const
  if (current.workspaceId !== run.workspaceId || prior && authority.some(field => prior[field] !== current[field])) {
    throw new ActionFailureError('executionAccountUnavailable')
  }
  definition.executionIdentity = current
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
