import { apiKeyOptionId, creditsOptionId, parseCreditsOption } from '../bot-model-menu-view'
import { hostedModelSelectionSchema, matchesSelectionScope, type HostedModelScope, type HostedRuntimeSnapshot } from '../hosted-model-selection'
import { foremanModel } from './foreman-input'

/** A thread keeps its last actual offer when the Bot's defaults change.
 * Only turn-local, non-secret picker ids are exposed to its owner. */
export function frozenForemanModel(scope: HostedModelScope, runtime: HostedRuntimeSnapshot, deviceId?: string | null) {
  if (!runtime.model || runtime.harness !== 'ai_sdk') return
  let id: string
  if (deviceId) {
    if (runtime.modelSelection) return
    id = 'device:' + deviceId + ':' + runtime.model
  } else if (runtime.modelSelection) {
    const choice = hostedModelSelectionSchema.safeParse(runtime.modelSelection)
    if (!choice.success || !matchesSelectionScope(scope, choice.data) || choice.data.modelId !== runtime.model) return
    id = choice.data.type === 'subscription' ? choice.data.bindingId : apiKeyOptionId(choice.data.keyId, runtime.model)
  } else {
    id = creditsOptionId(runtime.model)
    if (!parseCreditsOption(id)) return
  }
  return foremanModel.safeParse({ id, effort: runtime.effort }).data
}

/** A subscription's per-Bot binding can have a different id from its
 * picker entry. Only the same account AND model may identify that row. */
export function displayedForemanModel(scope: HostedModelScope, runtime: HostedRuntimeSnapshot, deviceId: string | null, stored: unknown) {
  const frozen = frozenForemanModel(scope, runtime, deviceId)
  if (!frozen) return null
  const selection = runtime.modelSelection
  if (selection?.type !== 'subscription') return frozen
  const previous = foremanModel.safeParse(stored).data
  return { ...frozen, id: previous?.id ?? frozen.id, entryId: `subscription:${selection.connectionId}:${selection.modelId}` }
}
