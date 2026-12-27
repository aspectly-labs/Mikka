import type { modelDetails } from './model-catalog'
import type { ModelSpeedMode } from './model-routing'

interface ModelToggle { enabled: boolean; fresh: boolean; manual: boolean }
export interface ModelSettings {
  refreshedAt?: string | null
  autoEnable: boolean
  models: Record<string, ModelToggle>
  /** Server-discovered speed modes per model id (from provider /models capability metadata). */
  speedModes?: Record<string, readonly ModelSpeedMode[]>
  modelInfo?: Record<string, ReturnType<typeof modelDetails>>
}

export function reconcileSubscriptionModels(ids: string[], previous?: ModelSettings | null): ModelSettings {
  const autoEnable = previous?.autoEnable ?? true
  // Keep choices during a temporary absence. Only reported ids are offered.
  const models: Record<string, ModelToggle> = Object.assign(Object.create(null), previous?.models)
  for (const id of ids) {
    const prior = models[id]
    if (prior?.manual) continue
    models[id] = { enabled: autoEnable || prior?.enabled === true, fresh: false, manual: false }
  }
  return { ...previous, autoEnable, models }
}

export function modelEnabled(settings: ModelSettings | null | undefined, id: string) {
  return settings?.models[id]?.enabled ?? true
}
