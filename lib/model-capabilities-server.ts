import 'server-only'
import type { Pool } from 'pg'
import type { CatalogModel } from './model-catalog'
import type { UsableApiKey } from './model-api-keys'
import { providerSupportsOpenAIModes } from './model-catalog-metadata'
import { daybreakTierFor, modelKeyOf, PRO_MODELS, resolveModelCapabilities, type DaybreakTier, type ModelCapabilities } from './model-capabilities'
import type { ModelSpeedMode } from './model-routing'

export function jsonBoolMap(value: unknown): Record<string, boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return Object.keys(out).length ? out : null
}

export function subscriptionSpeedModes(
  provider: string,
  model: string,
  cap: Pick<ConnectionCatalogue, 'current' | 'priority' | 'ultrafast' | 'fast'> | undefined,
): readonly ModelSpeedMode[] {
  if (!cap?.current) return []
  const modes: ModelSpeedMode[] = []
  if ((provider === 'codex' ? cap.priority : cap.fast)?.[model]) modes.push('fast')
  if (cap.ultrafast?.[model]) modes.push('ultrafast')
  return modes
}

interface ConnectionCatalogue {
  current: boolean
  priority: Record<string, boolean> | null
  ultrafast: Record<string, boolean> | null
  fast: Record<string, boolean> | null
  efforts: Record<string, string[]> | null
  defaults: Record<string, string> | null
  /** Model → the Daybreak tiers the account's catalogue offers it (`available_access_programs.cyber`, models.go). */
  daybreak: Record<string, string[]> | null
}

export function creditsCapabilities(model: CatalogModel): ModelCapabilities {
  return resolveModelCapabilities({
    modelId: model.id, advertisedEfforts: model.reasoning, contextWindow: model.contextWindow,
    speedModes: model.speedModes, pro: PRO_MODELS.has(modelKeyOf(model.id, 'mikka')),
  })
}

export function apiKeyCapabilities(key: UsableApiKey, modelId: string): ModelCapabilities {
  const info = key.modelInfo?.[modelId]
  const openai = providerSupportsOpenAIModes(key.provider)
  return resolveModelCapabilities({
    modelId, provider: key.provider, advertisedEfforts: info?.reasoning ?? [], contextWindow: info?.contextWindow,
    speedModes: key.modelSpeedModes?.[modelId],
    pro: openai && key.responsesApi && info?.pro === true,
    daybreak: openai ? daybreakTierFor(key.daybreak, modelId) : undefined,
  })
}

/** A seat's tier for a model: what its catalogue offers, Blue before Red, as Codex picks (`ModelAccessPrograms::daybreak`). */
const seatTier = (tiers: readonly string[] | undefined): DaybreakTier | undefined =>
  tiers?.includes('blue') ? 'blue' : tiers?.includes('red') ? 'red' : undefined

const stringLists = (value: unknown): Record<string, string[]> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, string[]> = {}
  for (const [model, list] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(list)) out[model] = list.filter((level): level is string => typeof level === 'string')
  }
  return out
}
const strings = (value: unknown): Record<string, string> | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

// An older revision cannot describe the currently connected account.
export async function subscriptionCapabilityReader(query: Pick<Pool, 'query'>, connectionIds: readonly string[]) {
  const ids = [...new Set(connectionIds)]
  const rows = ids.length ? await query.query<{ id: string; epoch: string; revision: string | null; prioritySupport: unknown; ultrafastSupport: unknown; fastSupport: unknown; effortSupport: unknown; defaultEffort: unknown; daybreakSupport: unknown }>(
      `SELECT id::text AS id, epoch::text AS epoch, "modelCatalog"->>'revision' AS revision,
         "modelCatalog"->'prioritySupport' AS "prioritySupport", "modelCatalog"->'ultrafastSupport' AS "ultrafastSupport",
         "modelCatalog"->'fastSupport' AS "fastSupport", "modelCatalog"->'effortSupport' AS "effortSupport",
         "modelCatalog"->'defaultEffort' AS "defaultEffort", "modelCatalog"->'daybreakSupport' AS "daybreakSupport"
       FROM byos_connections WHERE id::text = ANY($1)`, [ids]).then(result => result.rows) : []
  const connections = new Map<string, ConnectionCatalogue>(rows.map(row => {
    const current = row.revision !== null && row.revision === row.epoch
    return [row.id, {
      current, priority: jsonBoolMap(row.prioritySupport), ultrafast: jsonBoolMap(row.ultrafastSupport), fast: jsonBoolMap(row.fastSupport),
      efforts: current ? stringLists(row.effortSupport) : null, defaults: current ? strings(row.defaultEffort) : null,
      daybreak: current ? stringLists(row.daybreakSupport) : null,
    }]
  }))

  return function capabilities(connectionId: string, provider: string, model: string): ModelCapabilities {
    const connection = connections.get(connectionId)
    return resolveModelCapabilities({
      modelId: model, provider, speedModes: subscriptionSpeedModes(provider, model, connection),
      advertisedEfforts: connection?.efforts && Object.hasOwn(connection.efforts, model) ? connection.efforts[model] : undefined,
      advertisedDefault: connection?.defaults?.[model],
      // A seat never offers Pro; Codex's account catalogue says which Daybreak tiers it offers the model.
      pro: false,
      daybreak: provider === 'codex' ? seatTier(connection?.daybreak?.[model]) : undefined,
    })
  }
}
