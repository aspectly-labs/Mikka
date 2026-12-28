import { resolveDefaultHostedModel } from './abuse/resolve'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { agentModelSourceSchema } from './agent-model'
import type { SubscriptionService } from './subscription-service'

export { hostedApiKeySnapshotSchema, hostedModelSelectionSchema, selectionScope } from './hosted-model-selection'
export type { HostedSubscriptionSnapshot, HostedApiKeySnapshot, HostedModelSelection, HostedRuntimeSnapshot, HostedModelScope } from './hosted-model-selection'
import { hostedSubscriptionSnapshotSchema, hostedModelSelectionSchema, matchesSelectionScope, type HostedSubscriptionSnapshot, type HostedRuntimeSnapshot, type HostedModelScope } from './hosted-model-selection'

export interface HostedModelDependencies {
  service(): SubscriptionService
  workspace(ownerId: string, workspaceId: string): Promise<void>
}
const refuse = () => new SubscriptionRefusal('binding_mismatch')
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Model resolution cancelled', 'AbortError')
}
/** Called only inside first execution reservation, never before replay lookup. */
export async function freezeHostedModelSelection(scope: HostedModelScope, runtime: HostedRuntimeSnapshot, selection: unknown, dependencies: HostedModelDependencies): Promise<HostedRuntimeSnapshot & { modelSelection?: HostedSubscriptionSnapshot }> {
  if (selection === undefined) return { harness: runtime.harness, model: runtime.model }
  if (runtime.harness !== 'ai_sdk' || !scope.workspaceId) throw refuse()
  const requested = agentModelSourceSchema.safeParse(selection)
  if (!requested.success) throw refuse()
  const { binding, connection } = await dependencies.service().repository.bindingConnection(scope.ownerId, requested.data.bindingId)
  const value = hostedSubscriptionSnapshotSchema.parse({
    ...(scope.botId === null ? {coordinator:true} : {}),
    type: 'subscription', bindingId: binding.id, ownerId: binding.ownerId,
    consumerId: binding.consumerId, workspaceId: binding.workspaceId,
    connectionId: binding.connectionId, connectionRevision: binding.connectionRevision,
    modelId: binding.modelId, route: binding.route,
  })
  if (!matchesSelectionScope(scope, value)) throw refuse()
  await dependencies.workspace(scope.ownerId, value.workspaceId)
  if (!connection) throw new SubscriptionRefusal('account_unavailable')
  // The connection is the subscription owner's, from any workspace; the binding carries the run's workspace.
  if (connection.ownerId !== value.ownerId || Number(connection.epoch) !== value.connectionRevision || connection.state !== 'connected') throw refuse()
  return { harness: 'ai_sdk', model: value.modelId, modelSelection: value }
}
/** Re-check the frozen identity, not the latest/default binding, on every model call. */
export async function resolveFrozenHostedModel(scope: HostedModelScope, runtime: HostedRuntimeSnapshot, dependencies: HostedModelDependencies, signal?: AbortSignal) {
  cancelled(signal)
  if (runtime.harness !== 'ai_sdk' || !runtime.model) throw refuse()
  const tier = runtime.serviceTier === 'fast' || runtime.serviceTier === 'ultrafast' ? runtime.serviceTier : undefined
  if (runtime.pro && (tier || runtime.effort || runtime.modelSelection?.type === 'subscription')) throw new Error('model_pro_unavailable')
  if (runtime.modelSelection === undefined) return resolveDefaultHostedModel(scope, runtime.model, tier, runtime.effort, runtime.pro)
  const frozen = hostedModelSelectionSchema.parse(runtime.modelSelection)
  if (!matchesSelectionScope(scope, frozen) || runtime.model !== frozen.modelId) throw refuse()
  if (frozen.type === 'api_key') {
    cancelled(signal)
    const { resolveApiKeyChatModel } = await import('./model-api-key-chat')
    return resolveApiKeyChatModel(frozen, tier, runtime.pro, runtime.cyberAccessProgram)
  }
  const service = dependencies.service()
  const use = {
    ownerId: frozen.ownerId, workspaceId: frozen.workspaceId,
    consumerId: frozen.consumerId, bindingId: frozen.bindingId, execution: 'model',
  } as const
  const { observedModel } = await import('./tracing/ai')
  cancelled(signal)
  const model = await service.model(use, signal, frozen)
  cancelled(signal)
  return observedModel(model, { modelId: frozen.modelId, userId: scope.ownerId, route: 'subscription', provider: frozen.route === 'claude_cpa' ? 'anthropic' : 'openai', operation: frozen.coordinator ? 'coordinator' : 'bot' })
}
