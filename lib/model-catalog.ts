/** Client-safe model metadata from the server's Gateway catalogue. */
import { cleanModelId, modelVendor, type ModelVendor } from './model-display-name'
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
  variableProvider?: boolean
  variableContext?: boolean
  tags: string[]
  /** Reasoning efforts the model takes, empty when it has none. */
  reasoning: string[]
  /** Server-advertised speed modes (`fast`, `ultrafast`) from the Gateway catalogue. */
  speedModes?: readonly ModelSpeedMode[]
}

const CATALOG_ID = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._:-]*$/
/** A Gateway-shaped id (`vendor/model`), the only kind a Mikka 额度 choice stores. */
export const isCatalogId = (id: string) => id.length <= 128 && CATALOG_ID.test(id)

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

/** A catalogue entry by id in the supplied Gateway response. */
export function catalogModel(id: string, list: readonly CatalogModel[]): CatalogModel | undefined {
  return list.find(model => model.id === id)
}

const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** Project only fields declared by this endpoint. Never join catalogues by name. */
export function modelDetails(entry: Record<string, unknown>) {
  const perMillion = (value: unknown) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return
    const n = Number(value) * 1e6
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const price = entry.pricing && typeof entry.pricing === 'object' ? entry.pricing as Record<string, unknown> : null
  const input = perMillion(price?.input), output = perMillion(price?.output), cacheRead = perMillion(price?.input_cache_read), cacheWrite = perMillion(price?.input_cache_write)
  const options = Array.isArray(entry.reasoning_options)
    ? entry.reasoning_options.flatMap(option => option && typeof option === 'object' && Array.isArray((option as { values?: unknown }).values)
      ? ((option as { values: unknown[] }).values).filter((value): value is string => typeof value === 'string') : [])
    : []
  const capabilities = entry.capabilities as {
    effort?: Record<string, { supported?: boolean } | boolean>
    web_search?: { supported?: boolean }
    pro?: { supported?: boolean }
  } | undefined
  const effort = capabilities?.effort
  const reasoning = effort ? Object.entries(effort).flatMap(([level, value]) =>
    effort.supported !== false && typeof value === 'object' && value?.supported === true ? [level] : []) : options
  const label = entry.display_name ?? entry.displayName ?? (entry.id ? entry.name : undefined)
  return {
    name: typeof label === 'string' && label.trim() ? label.trim() : null,
    contextWindow: tokenCount(entry.context_window ?? entry.max_input_tokens ?? entry.inputTokenLimit ?? entry.context_length),
    pricing: input === undefined || output === undefined ? null : { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) },
    reasoning,
    webSearch: capabilities?.web_search?.supported === true || (Array.isArray(entry.tags) && entry.tags.includes('web-search')),
    pro: capabilities?.pro?.supported === true,
  }
}

/** Gateway `/v1/models` entry → catalogue entry, or null for a model a chat cannot use (not a language model, no tools). */
export function parseGatewayModel(raw: unknown): CatalogModel | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const id = typeof entry.id === 'string' ? entry.id : ''
  const tags = Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string') : []
  if (typeof entry.owned_by !== 'string' || !entry.owned_by || !isCatalogId(id) || entry.type !== 'language' || !tags.includes('tool-use') || id.endsWith('-batch')) return null
  const { contextWindow, pricing, reasoning } = modelDetails(entry)
  const price = entry.pricing as Record<string, unknown> | undefined
  const variableContext = ['input', 'output', 'input_cache_read', 'input_cache_write'].some(field => {
    const tiers = price?.[`${field}_tiers`]
    return Array.isArray(tiers) && tiers.some(tier => tier.cost !== price?.[field])
  })
  const speedModes = extractProviderSpeedModes(entry)
  return {
    id, vendor: entry.owned_by,
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : cleanModelId(id),
    contextWindow, maxTokens: tokenCount(entry.max_tokens), pricing, tags, reasoning,
    ...(variableContext ? { variableContext } : {}),
    ...(price?.varies_by_provider === true ? { variableProvider: true } : {}),
    ...(speedModes && speedModes.length ? { speedModes } : {}),
  }
}

