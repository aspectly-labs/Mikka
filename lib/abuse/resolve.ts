import type { ModelRoutingEffort } from '../model-routing'
import type { HostedModelScope } from '../subscription-model-snapshot'
/** Keep Node billing/custody out of the Workflow VM schema imports. */
export async function resolveDefaultHostedModel(
  scope: HostedModelScope,
  modelId: string,
  pro = false,
  effort?: ModelRoutingEffort,
) {
  'use step'
  const { executionWorkspace } = await import('../execution-settings')
  const { hostedModel } = await import('./model')
  return hostedModel(
    scope.workspaceId ?? (await executionWorkspace(scope.ownerId, scope.botId)),
    modelId,
    undefined,
    scope.ownerId,
    { operation: scope.botId ? 'bot' : 'coordinator' }, pro, effort,
  )
}
