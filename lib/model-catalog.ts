/** Client-safe model metadata from the server's Gateway catalogue. */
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
  variableProvider?: boolean
  variableContext?: boolean
  tags: string[]
  /** Reasoning efforts the model takes, empty when it has none. */
  reasoning: string[]
  /** Advertised speed modes the Gateway can send to this vendor. */
  speedModes?: readonly ModelSpeedMode[]
  pro?: boolean
}

const CATALOG_ID = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._:-]*$/
/** A Gateway-shaped id (`vendor/model`), the only kind a Mikka 额度 choice stores. */
export const isCatalogId = (id: string) => id.length <= 128 && CATALOG_ID.test(id)

const PRESET_VENDOR: Readonly<Record<string, string>> = {
  anthropic: 'anthropic', openai: 'openai', deepseek: 'deepseek', kimi: 'moonshotai',
} satisfies Record<ApiKeyPreset, string>

const PICKER_VENDOR: Readonly<Record<string, string>> = { ...PRESET_VENDOR, claude: 'anthropic', codex: 'openai' }

/** Picker grouping preserves the complete native ID, including any provider namespace. */
export function nativeModelKey(provider: string, model: string): string | undefined {
  if (Object.hasOwn(PICKER_VENDOR, provider)) return `${PICKER_VENDOR[provider]}/${model}`
}

/** Qualify only a preset's exact native ID. Display-name heuristics never authorize a route. */
export function presetCatalogId(provider: string, model: string): string | undefined {
  if (!Object.hasOwn(PRESET_VENDOR, provider)) return
  const id = `${PRESET_VENDOR[provider]}/${model}`
  return isCatalogId(id) ? id : undefined
}

const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** Project only fields declared by this endpoint. Never join catalogues by name. */
export function modelDetails(entry: Record<string, unknown>) {
  const perMillion = (value: unknown) => {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return
    const n = Number(value) * 1e6
    return Number.isFinite(n) && n >= 0 ? Number(n.toPrecision(15)) : undefined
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

export function wireTier(vendor: string | undefined, tier?: ModelSpeedMode) {
  if (vendor === 'openai') return tier === 'fast' ? 'priority' : tier
  if (vendor === 'anthropic' && tier === 'fast') return tier
}

/** Gateway `/v1/models` entry → catalogue entry, or null for a model a chat cannot use (not a language model, no tools). */
export function parseGatewayModel(raw: unknown): CatalogModel | null {
  if (!raw || typeof raw !== 'object') return null
  const entry = raw as Record<string, unknown>
  const vendor = entry.owned_by
  const id = typeof entry.id === 'string' ? entry.id : ''
  const tags = Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string') : []
  if (typeof vendor !== 'string' || !vendor || !isCatalogId(id) || entry.type !== 'language' || !tags.includes('tool-use') || id.endsWith('-batch')) return null
  const { name, contextWindow, pricing, reasoning, pro } = modelDetails(entry)
  const price = entry.pricing as Record<string, unknown> | undefined
  const variableContext = ['input', 'output', 'input_cache_read', 'input_cache_write'].some(field => {
    const tiers = price?.[`${field}_tiers`]
    return Array.isArray(tiers) && tiers.some(tier => tier.cost !== price?.[field])
  })
  const speedModes = extractProviderSpeedModes(entry)?.filter(mode => wireTier(vendor, mode))
  return {
    id, vendor, name: name ?? id,
    contextWindow, maxTokens: tokenCount(entry.max_tokens), pricing, tags, reasoning,
    ...(pro && id.startsWith('openai/') && pricing ? { pro } : {}),
    ...(variableContext ? { variableContext } : {}),
    ...(price?.varies_by_provider === true ? { variableProvider: true } : {}),
    ...(speedModes?.length ? { speedModes } : {}),
  }
}

