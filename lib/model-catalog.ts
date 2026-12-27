/** Client-safe model metadata from the server's Gateway catalogue. */
import { catalogProviderLab } from './model-catalog-metadata'
import { cleanModelId, modelVendor, type ModelVendor } from './model-display-name'
import type { ApiKeyPreset } from './model-api-key-providers'
import { extractProviderSpeedModes, type ModelSpeedMode } from './model-routing'

export interface CatalogModel {
  /** `vendor/model`, as the Gateway names it. */
  id: string
  /** The Gateway's `owned_by` (anthropic, openai, moonshotai, zai…). */
  vendor: string
  /** The Gateway's display name. */
  name: string
  contextWindow: number | null
  maxTokens: number | null
  /** USD per million tokens, the provider's list price. */
  pricing: { input: number; output: number; cacheRead?: number; cacheWrite?: number } | null
  tags: string[]
  /** Reasoning efforts the model takes, empty when it has none. */
  reasoning: string[]
  /** Server-advertised speed modes (`fast`, `ultrafast`) from the Gateway catalogue. */
  speedModes?: readonly ModelSpeedMode[]
}

const CATALOG_ID = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._:-]*$/
/** A Gateway-shaped id (`vendor/model`), the only kind a Mikka 额度 choice stores. */
export const isCatalogId = (id: string) => id.length <= 128 && CATALOG_ID.test(id)

const PRESET_VENDOR: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', openai: 'openai', deepseek: 'deepseek', kimi: 'moonshotai',
} satisfies Record<ApiKeyPreset, string>

/** Qualify only a preset's exact native ID. Display-name heuristics never authorize a route. */
export function presetCatalogId(provider: string, model: string): string | undefined {
  if (!Object.hasOwn(PRESET_VENDOR, provider)) return
  const id = `${PRESET_VENDOR[provider]}/${model}`
  return isCatalogId(id) ? id : undefined
}

/** Who makes a model, for its mark: the catalogue's own vendor prefix first, then the name. */
export function vendorOf(id: string): ModelVendor {
  return modelVendor(id)
}

const ANTHROPIC = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/
/**
 * The catalogue id a subscription or API-key model corresponds to, or null
 * when it has none: `claude-opus-5-5` → `anthropic/claude-opus-5.5`,
 * `gpt-6-luna` → `openai/gpt-6-luna`, `deepseek-v4-pro` → `deepseek/deepseek-v4-pro`.
 * The caller checks the result against the catalogue it holds.
 */
export function catalogIdFor(modelId: string): string | null {
  const trimmed = modelId.trim().toLowerCase()
  if (isCatalogId(trimmed)) return trimmed
  const clean = cleanModelId(trimmed)
  const claude = ANTHROPIC.exec(clean)
  if (claude) return `anthropic/claude-${claude[1]}-${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  const prefix: Partial<Record<ModelVendor, string>> = { openai: 'openai', deepseek: 'deepseek', google: 'google', moonshot: 'moonshotai',
    alibaba: 'alibaba', zhipu: 'zai', minimax: 'minimax', mistral: 'mistral', meta: 'meta', xai: 'spacexai' }
  const vendor = prefix[modelVendor(clean)]
  return vendor && clean ? `${vendor}/${clean}` : null
}

/** Metadata follows the connection's own provider, even when a model has a new name. */
export function gatewayEntryFor(catalog: ReadonlyMap<string, CatalogModel>, model: string, provider: string) {
  if (provider === 'custom') return isCatalogId(model) ? catalog.get(model) : undefined
  const preset = catalogProviderLab(provider) ?? provider
  const exact = presetCatalogId(preset, model)
  const entry = (exact ? catalog.get(exact) : undefined) ?? catalog.get(catalogIdFor(model) ?? model)
  return entry?.vendor === PRESET_VENDOR[preset] ? entry : undefined
}

/** A catalogue entry by id in the supplied Gateway response. */
export function catalogModel(id: string, list: readonly CatalogModel[]): CatalogModel | undefined {
  return list.find(model => model.id === id)
}

/** Gateway `/v1/models` entry → catalogue entry, or null for a model a chat cannot use (not a language model, no tools). */
export function parseGatewayModel(raw: unknown): CatalogModel | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const id = typeof entry.id === 'string' ? entry.id : ''
  const tags = Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string') : []
  if (!isCatalogId(id) || entry.type !== 'language' || !tags.includes('tool-use') || id.endsWith('-batch')) return null
  const perMillion = (value: unknown) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return
    const n = Number(value) * 1e6
    // Remove binary scaling noise without rounding tiny rates to a fixed decimal place.
    return Number.isFinite(n) && n >= 0 ? Number(n.toPrecision(15)) : undefined
  }
  const price = entry.pricing && typeof entry.pricing === 'object' ? entry.pricing as Record<string, unknown> : null
  const input = perMillion(price?.input), output = perMillion(price?.output), cacheRead = perMillion(price?.input_cache_read), cacheWrite = perMillion(price?.input_cache_write)
  const reasoning = Array.isArray(entry.reasoning_options)
    ? entry.reasoning_options.flatMap(option => option && typeof option === 'object' && Array.isArray((option as { values?: unknown }).values)
      ? ((option as { values: unknown[] }).values).filter((value): value is string => typeof value === 'string') : [])
    : []
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
  const speedModes = extractProviderSpeedModes(entry)
  return {
    id, vendor: typeof entry.owned_by === 'string' ? entry.owned_by : id.split('/')[0],
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : cleanModelId(id),
    contextWindow: count(entry.context_window), maxTokens: count(entry.max_tokens),
    pricing: input === undefined || output === undefined ? null : { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) },
    tags, reasoning,
    ...(speedModes && speedModes.length ? { speedModes } : {}),
  }
}

