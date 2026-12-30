import 'server-only'
import { pool } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import { quotaWorkerDefinition, retryWorkerDefinition, type WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import { runBlockedEvent, type QuotaApiKey } from '@/lib/coordinator-events'
import { freezeExecutionIdentity, revalidateExecutionIdentity, type ExecutionIdentity } from './execution-identity'
import type { ProjectExecutionRefusal } from './project-resources/run-lease'
import type { PoolClient } from 'pg'
import type { CatalogModel } from './model-catalog'
import type { OrderHarness } from './model-order-plan'
import { creditsCapabilities } from './model-capabilities-server'
import { hostedModelEnabled } from './enabled-models'
import type { RunApiKey } from '@/lib/run-credential-source'
import { AgentProfileError } from './factory/agent-profile-definition'

type Run = typeof agentRuns.$inferSelect

export type QuotaChoice = RunApiKey | { credits: CatalogModel | undefined } | null

function quotaKeyModel(source: WorkerDefinitionSnapshot) {
  const model = source.cliModelSelection === 'explicit' ? source.model : source.subscription?.modelId
  const routing = source.modelDispatch?.routing
  return routing && routing.model !== model ? undefined : model
}

type Scope = { harness: OrderHarness; workspaceId: string }

/** Bind the requested source under the run lock. A cloud plan may recheck
 * its exact key here, but cannot select another key if that one disappeared. */
export async function quotaTarget(query: Pick<PoolClient, 'query'>, run: Run, scope: Scope, choice: QuotaChoice | 'apiKey') {
  const source = run.agentDefinition!, effort = source.agentProfile?.effort
  if (!choice) return { target: source, key: null }
  let key: QuotaApiKey | undefined, target: WorkerDefinitionSnapshot
  if (choice === 'apiKey' || 'keyId' in choice) {
    const pinned = choice === 'apiKey' ? undefined : choice, model = quotaKeyModel(source)
    if (!model || pinned && pinned.model !== model) return
    const { quotaFallbackApiKey } = await import('./run-credential-source')
    key = await quotaFallbackApiKey(query, { ownerId: run.userId, ...scope, model, keyId: pinned?.keyId, effort })
    if (!key) return
    target = quotaWorkerDefinition(source, run.prompt, key)
  } else {
    const offer = choice.credits
    if (!offer || !await hostedModelEnabled(query, run.userId, 'share') ||
        (effort && !creditsCapabilities(offer).efforts.includes(effort))) throw new ActionFailureError('executionModelUnknown')
    target = quotaWorkerDefinition(source, run.prompt, { credits: offer.id })
  }
  if (target.agentProfile) {
    if (!run.issueId) throw new ActionFailureError('runInvalid')
    const { assertProfileSelection } = await import('./factory/agent-profile')
    try { await assertProfileSelection(query, { ownerId: run.userId, workspaceId: scope.workspaceId }, target.agentProfile) }
    catch (error) {
      if (!key || !(error instanceof AgentProfileError)) throw error
      // Automatic fallback must leave an incompatible role paused.
      return undefined
    }
  }
  return { target, key: key ?? null }
}

function placeContinuation(target: WorkerDefinitionSnapshot, prompt: string, placement?: WorkerDefinitionSnapshot | null) {
  const definition = retryWorkerDefinition(target, prompt)!
  if (placement) {
    definition.repositoryAdmission = placement.repositoryAdmission
    definition.taskCompute = placement.taskCompute
    definition.taskMachine = placement.taskMachine
    if (!placement.allowLocalRecovery) delete definition.allowLocalRecovery
    definition.definitionDigest = workerDefinitionDigest(definition)
  }
  return definition
}

function sameAuthority(prior: ExecutionIdentity | null | undefined, current: ExecutionIdentity | undefined) {
  const authority = ['requester', 'executionPrincipal', 'outputOwner', 'botId', 'botOwner', 'workspaceId'] as const
  return !prior || !!current && authority.every(field => prior[field] === current[field])
}

/** The host admitted a credential and cloud placement, never a replacement
 * standing policy. Rebuild from the locked parent and verify actual content. */
export function quotaContinuationMatches(prior: Run, retry: Run) {
  const source = prior.agentDefinition, actual = retry.agentDefinition
  if (!source || !actual || retry.workspaceId !== prior.workspaceId || !sameAuthority(source.executionIdentity, actual.executionIdentity)) return false
  if (actual.apiKey && actual.apiKey.model !== quotaKeyModel(source)) return false
  const target = actual.apiKey ?? (actual.credits && { credits: actual.credits.model })
  const identity = actual.executionIdentity
  const cloud = identity && identity.requester === prior.userId && identity.workspaceId === prior.workspaceId && identity.billingAccount.runtime.kind !== 'local_device'
  const expected = placeContinuation(target ? quotaWorkerDefinition(source, retry.prompt, target) : source, retry.prompt, cloud ? actual : null)
  return actual.modelSource === expected.modelSource && actual.cliModelSelection === expected.cliModelSelection &&
    actual.definitionDigest === expected.definitionDigest && workerDefinitionDigest(actual) === expected.definitionDigest
}

/** Keep the parent's policy, replacing only the authorized route and placement. */
export async function continuationDefinition(run: Run, prompt: string, target: WorkerDefinitionSnapshot, queued?: Run) {
  if (!run.workspaceId || (queued && queued.workspaceId !== run.workspaceId)) throw new ActionFailureError('executionAccountUnavailable')
  const prior = await revalidateExecutionIdentity(pool, run)
  const definition = placeContinuation(target, prompt, queued?.agentDefinition)
  const current = await freezeExecutionIdentity(pool, { ...(queued ?? run), agentDefinition: definition }, undefined, run.workspaceId)
  if (current.workspaceId !== run.workspaceId || !sameAuthority(prior, current)) {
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
