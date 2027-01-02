import 'server-only'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { sameModelSource, type OrderEntry, type OrderHarness } from '@/lib/model-order-plan'
import type { ModelRoutingEffort } from '@/lib/model-routing'
import type { ModelDispatch } from '@/lib/model-dispatch'
import { workerModelDispatchFromTarget, type WorkerDefinitionSnapshot, type WorkerModelDispatch } from '@/lib/agent-kit/worker'
import { runPolicySchema } from '@mikka/protocol/agent-policy'
import { intersectRunPolicy } from '@/lib/run-assignment-policy'

/**
 * A cloud run's model and the credential that serves it, chosen by its caller and passed to
 * queueCloudRun explicitly. The hosted runner starts a subscription run only on the
 * subscription's own model, so no run is ever frozen without one (decision: model is required,
 * a missing one fails at dispatch instead of being filled in).
 */
export type RunModel = { model: string; subscriptionBindingId?: string; apiKeyId?: string; modelDispatch?: WorkerModelDispatch; agentProfile?: WorkerDefinitionSnapshot['agentProfile']; policyCeiling?: WorkerDefinitionSnapshot['policyCeiling'] }

/** Changing a model or placement within the same owned task is not a new
 * permission grant. The queue retains its source ceiling even if a caller
 * selected another model instead of copying threadRunModel. */
export async function continuedRunPolicyCeiling(pool: Pick<Pool, 'query'>, ownerId: string, issueId: string,
  sourceRunId: string | undefined, selected: RunModel['policyCeiling']) {
  if (!sourceRunId) return selected
  const stmt = new PgDialect().sqlToQuery(sql`
    SELECT "agentDefinition"->'policyCeiling' AS ceiling
    FROM ${agentRuns} WHERE id=${sourceRunId} AND "userId"=${ownerId} AND "issueId"=${issueId}`)
  const { rows: [source] } = await pool.query<{ ceiling: unknown }>(stmt.sql, stmt.params)
  if (source?.ceiling == null) return selected
  const inherited = runPolicySchema.parse(source.ceiling)
  return selected ? intersectRunPolicy(selected, inherited) : inherited
}

/** queueCloudRun refuses a run with no model: nothing is written and nothing is dispatched. */
export class RunModelMissingError extends Error {
  constructor(readonly runId: string, readonly threadId: string | null) {
    super(`Run model missing (run ${runId}, thread ${threadId ?? 'new'})`)
    this.name = 'RunModelMissingError'
  }
}

/** A thread's next run keeps the model and credential its earlier run was frozen with; null when that run has none. */
export function threadRunModel(definition: Pick<WorkerDefinitionSnapshot, 'model' | 'subscription' | 'apiKey' | 'modelDispatch' | 'agentProfile' | 'policyCeiling'> | null | undefined): RunModel | null {
  const model = definition?.model?.trim()
  if (!model) return null
  const provenance = { ...(definition?.agentProfile ? { agentProfile: structuredClone(definition.agentProfile) } : {}), ...(definition?.modelDispatch ? { modelDispatch: structuredClone(definition.modelDispatch) } : {}),
    ...(definition?.policyCeiling ? { policyCeiling: structuredClone(definition.policyCeiling) } : {}) }
  if (definition?.apiKey) return { model, apiKeyId: definition.apiKey.keyId, ...provenance }
  if (definition?.subscription) return { model, subscriptionBindingId: definition.subscription.bindingId, ...provenance }
  return { model, ...provenance }
}

/** An owner can select another model on the same authorized account. */
export function sameAccountEntry(previous: RunModel | null, model?: string): import('../model-order-plan').DispatchEntry | undefined {
  const entry = previous?.modelDispatch?.entry ?? previous?.agentProfile?.targetEntry
  if (!previous || !entry || previous.model !== entry.model) return
  const source = entry.source
  if (previous.agentProfile && !sameModelSource(previous.agentProfile.targetEntry.source, source)) return
  if (source.kind === 'api_key' ? source.keyId !== previous.apiKeyId : !!previous.apiKeyId) return
  if ((source.kind === 'subscription') !== !!previous.subscriptionBindingId) return
  return model && model !== entry.model ? { ...entry, model } : entry
}

type RunModelScope = { ownerId: string; workspaceId: string; botId: string | null }
type RunModelChoice = RunModel | { error: 'machineUnavailable'; reason?: string }

// Match the requested effort before binding a subscription. Dispatch may
// omit unsupported defaults, but an explicit continuation cannot lose a pick.
async function selectedRunModel(pool: Pool, scope: RunModelScope, agentId: string,
  target: Exclude<ModelDispatch, { kind: 'none' }>, picked: boolean, frozenEffort?: ModelRoutingEffort, effort?: ModelRoutingEffort,
): Promise<RunModelChoice> {
  if (effort && (target.pro || effort !== (frozenEffort ?? target.effort))) return { error: 'machineUnavailable' }
  const { model, entry } = target
  const modelDispatch = workerModelDispatchFromTarget(target, { mode: picked ? 'picked' : 'preference', location: target.kind === 'cloud' ? 'cloud' : 'local' })
  if (entry.source.kind === 'api_key') return { model, apiKeyId: entry.source.keyId, modelDispatch }
  if (entry.source.kind === 'credits' || entry.source.kind === 'local_cli' || entry.harness === 'cursor') return { model, modelDispatch }
  const { bindAgentToConnection } = await import('@/lib/model-dispatch')
  const subscriptionBindingId = await bindAgentToConnection(pool, scope, agentId, entry.harness, entry.source.connectionId, model)
  return { model, subscriptionBindingId, modelDispatch }
}

/**
 * A new cloud run's model by 优先使用的模型 (decision 2026-11-02-1400): the first usable cloud entry for
 * this harness. A subscription entry is bound to the Agent so the run uses that account.
 */
export async function chooseCloudRunModel(pool: Pool, scope: RunModelScope, agentId: string, harness: OrderHarness,
  asked?: string, purpose: import('../cloud-template-models').CloudModelPurpose = 'desktop', exactEntry?: OrderEntry, frozenEffort?: ModelRoutingEffort, effort?: ModelRoutingEffort,
  skipCatalogueRefresh = false): Promise<RunModelChoice> {
  const { resolveModelDispatch } = await import('@/lib/model-dispatch')
  const target = await resolveModelDispatch(pool, scope, asked ? { harness, model: asked } : null, 'cloud', undefined, {
    cloudPurpose: purpose, harness, exactEntry, frozenEffort, skipCatalogueRefresh, requestedModel: asked && effort ? { id: asked, effort } : undefined,
  })
  if (target.kind !== 'cloud') return { error: 'machineUnavailable', ...(target.kind === 'none' ? { reason: target.reason } : {}) }
  return selectedRunModel(pool, scope, agentId, target, Boolean(asked), frozenEffort, effort)
}

/**
 * A new run's model on one computer by 优先使用的模型: the first entry that computer's Agent can run.
 * A local run is frozen with its model like a cloud one; it is no longer left to the CLI to choose.
 */
export async function chooseLocalRunModel(pool: Pool, scope: RunModelScope, agent: { id: string; deviceId: string; harness: OrderHarness },
  asked?: string, exactEntry?: OrderEntry, frozenEffort?: ModelRoutingEffort, effort?: ModelRoutingEffort,
  skipCatalogueRefresh = false): Promise<RunModelChoice> {
  const { resolveModelDispatch } = await import('@/lib/model-dispatch')
  const target = await resolveModelDispatch(pool, scope, asked ? { harness: agent.harness, model: asked } : null, 'local', agent.deviceId, {
    harness: agent.harness, agentId: agent.id, exactEntry, frozenEffort, skipCatalogueRefresh, bindSubscription: false,
    requestedModel: asked && effort ? { id: asked, effort } : undefined,
  })
  if (target.kind !== 'device' || target.agentId !== agent.id) return { error: 'machineUnavailable', ...(target.kind === 'none' ? { reason: target.reason } : {}) }
  return selectedRunModel(pool, scope, agent.id, target, Boolean(asked), frozenEffort, effort)
}
