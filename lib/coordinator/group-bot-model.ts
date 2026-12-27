import type { PoolClient } from 'pg'
import { withModelOptions } from '@/lib/model-effort'
import { modelRequestPolicy } from '@/lib/subscription-service-tier'
import type { HostedModelScope, HostedRuntimeSnapshot } from '@/lib/subscription-model-snapshot'

/** Use the same Bot binding choice and frozen non-secret references as its
 * private chat: no choice and no subscription runs the hosted default; a
 * missing chosen binding refuses.
 */
export async function freezeGroupBotModel(scope: HostedModelScope, client: PoolClient): Promise<HostedRuntimeSnapshot> {
  const [{ freezeBotModel }, { subscriptionRuntime, authorizeSubscriptionWorkspace }, { withDatabaseClient }, { hostedModelSelectionSchema }] = await Promise.all([
    import('@/lib/bot-model-selection'), import('@/lib/subscription-runtime'), import('@/lib/db'), import('@/lib/subscription-model-snapshot'),
  ])
  const value = await withDatabaseClient(client, () => freezeBotModel(scope, { service: () => subscriptionRuntime(), workspace: authorizeSubscriptionWorkspace }))
  return {
    harness: value.harness,
    model: value.model,
    ...(value.pro && { pro: value.pro }),
    ...(value.effort ? { effort: value.effort } : {}),
    ...(value.serviceTier && { serviceTier: value.serviceTier }),
    ...(value.modelSelection === undefined ? {} : { modelSelection: hostedModelSelectionSchema.parse(value.modelSelection) }),
    ...(value.cyberAccessProgram ? { cyberAccessProgram: value.cyberAccessProgram } : {}),
  }
}

export async function resolveGroupBotModel(scope: HostedModelScope, runtime: HostedRuntimeSnapshot, signal: AbortSignal) {
  const [{ resolveFrozenHostedModel }, { subscriptionRuntime, authorizeSubscriptionWorkspace }] = await Promise.all([
    import('@/lib/subscription-model-snapshot'), import('@/lib/subscription-runtime'),
  ])
  const policy = runtime.modelSelection?.type === 'subscription'
    ? modelRequestPolicy(runtime.modelSelection, runtime.serviceTier ?? 'standard', runtime.cyberAccessProgram)
    : undefined
  const model = await resolveFrozenHostedModel(scope, runtime, {
    service: () => subscriptionRuntime(false, false, policy ? { modelRequestPolicy: policy } : undefined),
    workspace: authorizeSubscriptionWorkspace,
  }, signal)
  return runtime.modelSelection ? withModelOptions(model, { effort: runtime.effort }) : model
}
