import 'server-only'
import type { Pool } from 'pg'
import { isCloudEdition } from './edition'
import { wireTier, type CatalogModel } from './model-catalog'
import { apiKeyChatProvider } from './model-gateway/provider-config'
import type { UsableApiKey } from './model-api-keys'
import { providerSupportsOpenAIModes } from './model-catalog-metadata'
import { daybreakTierFor, resolveModelCapabilities, type DaybreakTier, type ModelCapabilities } from './model-capabilities'
import type { ModelSpeedMode } from './model-routing'

function jsonBoolMap(value: unknown): Record<string, boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return Object.keys(out).length ? out : null
}

function subscriptionSpeedModes(
  provider: string,
  model: string,
  cap: ConnectionCatalogue | undefined,
): readonly ModelSpeedMode[] {
  if (!cap) return []
  const modes: ModelSpeedMode[] = []
  if ((provider === 'codex' ? cap.priority : cap.fast)?.[model]) modes.push('fast')
  if (cap.ultrafast?.[model]) modes.push('ultrafast')
  return modes
}

interface ConnectionCatalogue {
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
    advertisedEfforts: model.reasoning, contextWindow: model.contextWindow,
    speedModes: model.speedModes, pro: model.pro && !isCloudEdition(), // Cloud has no Pro token rate.
  })
}

export function apiKeyCapabilities(
  key: Pick<UsableApiKey, 'provider' | 'protocol' | 'responsesApi' | 'daybreak' | 'modelInfo' | 'modelSpeedModes'>,
  modelId: string, provider = apiKeyChatProvider(key),
): ModelCapabilities {
  const info = key.modelInfo?.[modelId]
  const openai = providerSupportsOpenAIModes(key.provider)
  return resolveModelCapabilities({
    advertisedEfforts: info?.reasoning, contextWindow: info?.contextWindow,
    speedModes: key.modelSpeedModes?.[modelId]?.filter(tier => wireTier(provider, tier)),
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

const capabilityColumns = `epoch::text AS epoch, "modelCatalog"->>'revision' AS revision,
  "modelCatalog"->'prioritySupport' AS "prioritySupport", "modelCatalog"->'ultrafastSupport' AS "ultrafastSupport",
  "modelCatalog"->'fastSupport' AS "fastSupport", "modelCatalog"->'effortSupport' AS "effortSupport",
  "modelCatalog"->'defaultEffort' AS "defaultEffort", "modelCatalog"->'daybreakSupport' AS "daybreakSupport"`

interface CatalogueRow {
  id: string
  epoch?: string
  revision?: string | null
  prioritySupport?: unknown
  ultrafastSupport?: unknown
  fastSupport?: unknown
  effortSupport?: unknown
  defaultEffort?: unknown
  daybreakSupport?: unknown
}

export async function subscriptionCapabilityReader(query: Pick<Pool, 'query'>, connectionIds: readonly string[]) {
  const ids = [...new Set(connectionIds)]
  const rows = ids.length ? (await query.query<CatalogueRow>(
    `SELECT id::text AS id, ${capabilityColumns} FROM byos_connections WHERE id::text = ANY($1)`, [ids])).rows : []
  return capabilityReader(rows)
}

/** Only the full display needs capabilities alongside each account's provider order. */
export async function subscriptionOrderMetadata(query: Pick<Pool, 'query'>, ownerId: string, ids: readonly string[], includeCapabilities = false) {
  const rows = ids.length ? (await query.query<CatalogueRow & { models: unknown }>(
    `SELECT id::text AS id,"modelCatalog"->'models' AS models${includeCapabilities ? `, ${capabilityColumns}` : ''}
       FROM byos_connections WHERE id::text = ANY($1) AND "ownerId"=$2`, [ids, ownerId])).rows : []
  return {
    listed: new Map(rows.map(row => [row.id, Array.isArray(row.models) ? row.models.map(String) : []])),
    capabilities: includeCapabilities ? capabilityReader(rows) : undefined,
  }
}

function capabilityReader(rows: CatalogueRow[]) {
  const connections = new Map<string, ConnectionCatalogue>()
  for (const row of rows) {
    // An older revision cannot describe the currently connected account.
    if (!row.revision || row.revision !== row.epoch) continue
    connections.set(row.id, {
      priority: jsonBoolMap(row.prioritySupport), ultrafast: jsonBoolMap(row.ultrafastSupport), fast: jsonBoolMap(row.fastSupport),
      efforts: stringLists(row.effortSupport), defaults: strings(row.defaultEffort), daybreak: stringLists(row.daybreakSupport),
    })
  }

  return function capabilities(connectionId: string, provider: string, model: string): ModelCapabilities {
    const connection = connections.get(connectionId)
    return resolveModelCapabilities({
      speedModes: subscriptionSpeedModes(provider, model, connection),
      advertisedEfforts: connection?.efforts && Object.hasOwn(connection.efforts, model) ? connection.efforts[model] : undefined,
      advertisedDefault: connection?.defaults?.[model],
      // A seat never offers Pro; Codex's account catalogue says which Daybreak tiers it offers the model.
      pro: false,
      daybreak: provider === 'codex' ? seatTier(connection?.daybreak?.[model]) : undefined,
    })
  }
}
