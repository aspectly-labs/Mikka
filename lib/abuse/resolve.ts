import type { ModelRoutingEffort, ModelSpeedMode } from '../model-routing'
import type { HostedModelScope } from '../subscription-model-snapshot'
/** Keep Node billing/custody out of the Workflow VM schema imports. */
export async function resolveDefaultHostedModel(
  scope: HostedModelScope,
  modelId: string,
  serviceTier?: ModelSpeedMode | true,
  effort?: ModelRoutingEffort,
  pro?: true,
) {
  'use step'
  // Older durable calls used this slot for Pro. Never replay one on a different tier.
  if (serviceTier === true) throw new Error('model_pro_unavailable')
  const { executionWorkspace } = await import('../execution-settings')
  const { hostedModel } = await import('./model')
  return hostedModel(
    scope.workspaceId ?? (await executionWorkspace(scope.ownerId, scope.botId)),
    modelId,
    undefined,
    scope.ownerId,
    { operation: scope.botId ? 'bot' : 'coordinator' }, serviceTier, effort, pro,
  )
}
