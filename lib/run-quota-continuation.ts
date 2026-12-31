import 'server-only'
import { sameRunInput } from './run-prompt-copy'
import { isDeepStrictEqual } from 'node:util'
import { pool } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import type { agentRuns } from '@/lib/db/schema'
import { quotaWorkerDefinition, retryWorkerDefinition, type WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { workerDefinitionDigest } from '@/lib/agent-kit/worker-digest'
import type { QuotaApiKey } from '@/lib/coordinator-events'
import { freezeExecutionIdentity, revalidateExecutionIdentity, type ExecutionIdentity } from './execution-identity'
import type { PoolClient } from 'pg'
import type { CatalogModel } from './model-catalog'
import type { OrderHarness } from './model-order-plan'
import { creditsCapabilities } from './model-capabilities-server'
import { hostedModelEnabled } from './enabled-models'
import { quotaKeyOffers } from '@/lib/run-credential-source'
import { AgentProfileError } from './factory/agent-profile-definition'

type Run = typeof agentRuns.$inferSelect

export type QuotaChoice = { keyId: string } | { model: string; credits: CatalogModel | undefined } | null

function quotaKeyModel(source: WorkerDefinitionSnapshot) {
  const model = source.cliModelSelection === 'explicit' ? source.model : source.subscription?.modelId
  const routing = source.modelDispatch?.routing
  return routing && routing.model !== model ? undefined : model
}

type Scope = { harness: OrderHarness; workspaceId: string }

export async function quotaOffers(query: Pick<PoolClient, 'query'>, run: Run, scope: Scope) {
  const source = run.agentDefinition!
  return quotaKeyOffers(query, { ownerId: run.userId, ...scope, model: quotaKeyModel(source),
    effort: source.agentProfile?.effort ?? source.modelDispatch?.effort })
}

/** Only the owner can select a new billing source. Resolve that id again under
 * the run lock so revocation between rendering and submission cannot redirect it. */
export async function quotaTarget(query: Pick<PoolClient, 'query'>, run: Run, scope: Scope, choice: QuotaChoice) {
  const source = run.agentDefinition!, effort = source.agentProfile?.effort
  if (!choice) {
    if (source.subscription) {
      const { nativeRunBinding } = await import('./computer/native-run-binding')
      const binding = await nativeRunBinding(query, run.userId, run.agentId, scope.harness, scope.workspaceId, source.subscription.bindingId)
      const original = source.modelDispatch?.entry?.source
      if (!binding || binding.id !== source.subscription.bindingId || binding.modelId !== source.subscription.modelId ||
          (original && (original.kind !== 'subscription' || original.connectionId !== binding.connectionId)))
        throw new ActionFailureError('executionAccountUnavailable')
    }
    return { target: source, key: null }
  }
  let key: QuotaApiKey | undefined, target: WorkerDefinitionSnapshot
  if ('keyId' in choice) {
    key = (await quotaOffers(query, run, scope)).find(offer => offer.keyId === choice.keyId)
    if (!key) return
    target = quotaWorkerDefinition(source, run.prompt, key)
  } else {
    const offer = choice.credits
    if (!offer || offer.id !== choice.model || !await hostedModelEnabled(query, run.userId, 'share') ||
        (effort && !creditsCapabilities(offer).efforts.includes(effort))) throw new ActionFailureError('executionModelUnknown')
    target = quotaWorkerDefinition(source, run.prompt, { credits: offer.id })
  }
  if (target.agentProfile) {
    const { assertProfileSelection } = await import('./factory/agent-profile')
    try { await assertProfileSelection(query, { ownerId: run.userId, workspaceId: scope.workspaceId }, target.agentProfile) }
    catch (error) {
      if (!key || !(error instanceof AgentProfileError)) throw error
      // A source change cannot override the Worker's configured routing policy.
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
    definition.definitionDigest = workerDefinitionDigest(definition)
  }
  return definition
}

function sameAuthority(prior: ExecutionIdentity | null | undefined, current: ExecutionIdentity | undefined) {
  const authority = ['requester', 'executionPrincipal', 'outputOwner', 'botId', 'botOwner', 'workspaceId'] as const
  // A quota decision changes only the model account. The billed runtime
  // identifies the local device or the cloud platform and its payer.
  return !prior || !!current && authority.every(field => prior[field] === current[field]) &&
    isDeepStrictEqual(prior.billingAccount.runtime, current.billingAccount.runtime)
}

/** The host admitted a credential and cloud placement, never a replacement
 * standing policy. Rebuild from the locked parent and verify actual content. */
export function quotaContinuationMatches(prior: Run, retry: Run) {
  const source = prior.agentDefinition, actual = retry.agentDefinition
  if (!source || !actual || retry.agentId !== prior.agentId || retry.workspaceId !== prior.workspaceId || !sameAuthority(source.executionIdentity, actual.executionIdentity)) return false
  if (!sameRunInput(prior, retry)) return false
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
