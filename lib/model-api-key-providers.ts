/**
 * 「模型与订阅」: the API key providers a person can add, and the shape the
 * page, the model picker and the run injection share (orchestration.md § 1,
 * § 3, § 6). An Agent talks one protocol: Claude Code the Anthropic one, Codex
 * the OpenAI one. A preset provider serves every protocol its official API
 * speaks (DeepSeek and Kimi speak both, so one key runs on both Agents; Alex,
 * 2026-11-02); a custom provider serves the one protocol the person picked.
 */
import { z } from 'zod'

const API_KEY_PRESETS = ['anthropic', 'openai', 'deepseek', 'kimi'] as const
export type ApiKeyPreset = (typeof API_KEY_PRESETS)[number]
export type ApiKeyProvider = ApiKeyPreset | 'custom'
const API_KEY_PROTOCOLS = ['anthropic', 'openai', 'openai_responses', 'gemini'] as const
export type ApiKeyProtocol = (typeof API_KEY_PROTOCOLS)[number]
export type ApiKeyHarness = 'claude_code' | 'codex'

const MAX_CUSTOM_HEADERS = 20
const MAX_CUSTOM_HEADER_NAME_BYTES = 128
const MAX_CUSTOM_HEADER_VALUE_BYTES = 2048
const MAX_CUSTOM_HEADERS_TOTAL_BYTES = 16 * 1024

/** Hop-by-hop and security/auth/proxy headers that custom providers may never set. */
const BLOCKED_CUSTOM_HEADERS: ReadonlySet<string> = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'host',
  'cookie', 'set-cookie', 'authorization', 'x-api-key', 'x-goog-api-key',
  'x-litellm-api-key', 'x-litellm-call-id',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded',
  'origin', 'referer', 'accept-encoding',
])

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/
const HEADER_VALUE_PATTERN = /^[\t\x20-\x7e\x80-\xff]*$/
const utf8Encoder = new TextEncoder()
const utf8Bytes = (value: string) => utf8Encoder.encode(value).byteLength

// Stored rows may contain invalid entries. A request must pass every header
// through that same filter without dropping even one or it is rejected.
const customHeaders = z.record(z.string(), z.string()).transform((headers, ctx) => {
  const normalized = parseCustomHeaders(headers) ?? {}
  if (Object.keys(normalized).length !== Object.keys(headers).length) {
    ctx.addIssue({ code: 'custom', message: 'invalid_custom_headers' })
  }
  return normalized
}).optional()

// The desktop RPC and settings actions share the same strict request shapes.
// Testing a provider allows a short key and no label. Saving it requires both
// a full key and, for custom providers, a nonempty label.
export const MAX_MODELS = 200
export const modelId = z.string().trim().min(1).max(128)
const name = z.string().max(60).trim()
const apiKey = z.string().max(512).trim()
const baseUrl = z.string().max(500).trim().min(1)
const protocol = z.enum(API_KEY_PROTOCOLS)
const models = z.array(z.string().max(128).trim().min(1)).max(MAX_MODELS).optional()
const preset = { provider: z.enum(API_KEY_PRESETS), name: name.optional(), replaceId: z.uuid().optional() }
const custom = { ...preset, provider: z.literal('custom'), baseUrl, protocol, models, customHeaders }
export const addApiKeyInput = z.discriminatedUnion('provider', [
  z.strictObject({ ...preset, apiKey: apiKey.min(8) }),
  z.strictObject({ ...custom, name: name.min(1), apiKey: apiKey.min(8) }),
])
export const testApiKeyInput = z.discriminatedUnion('provider', [
  z.strictObject({ ...preset, apiKey: apiKey.min(1) }),
  z.strictObject({ ...custom, apiKey: apiKey.min(1) }),
])
export const detectProtocolInput = z.strictObject({ baseUrl, apiKey: apiKey.min(1), customHeaders })
export const updateApiKeyInput = z.strictObject({
  name: name.nullable().optional(),
  apiKey: apiKey.min(8).optional(),
  baseUrl: baseUrl.optional(),
  protocol: protocol.optional(),
  models,
  customHeaders: customHeaders.nullable(),
})

/** Safely reads stored/untrusted custom headers, dropping any blocked or invalid entries. */
export function parseCustomHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  const seen = new Set<string>()
  let count = 0
  let totalBytes = 0
  for (const [rawName, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawValue !== 'string') continue
    const name = rawName.trim()
    if (!name || !HEADER_NAME_PATTERN.test(name)) continue
    const lower = name.toLowerCase()
    if (BLOCKED_CUSTOM_HEADERS.has(lower) || seen.has(lower)) continue
    if (!HEADER_VALUE_PATTERN.test(rawValue)) continue
    const nameBytes = utf8Bytes(name)
    const valueBytes = utf8Bytes(rawValue)
    if (nameBytes > MAX_CUSTOM_HEADER_NAME_BYTES || valueBytes > MAX_CUSTOM_HEADER_VALUE_BYTES) continue
    if (count + 1 > MAX_CUSTOM_HEADERS || totalBytes + nameBytes + valueBytes > MAX_CUSTOM_HEADERS_TOTAL_BYTES) break
    seen.add(lower)
    out[name] = rawValue
    count++
    totalBytes += nameBytes + valueBytes
  }
  return count ? out : undefined
}

import { API_KEY_PRESET_ENDPOINTS } from './model-gateway/provider-config'
export { API_KEY_PRESET_ENDPOINTS } from './model-gateway/provider-config'

/** The models list a custom provider is checked against, by its protocol. */
export function customModelsUrl(baseUrl: string, protocol: ApiKeyProtocol): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (protocol === 'anthropic') return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  if (protocol === 'gemini') return base.endsWith('/v1beta') || base.endsWith('/v1') ? `${base}/models` : `${base}/v1beta/models`
  return `${base}/models`
}

/**
 * Where a bot chat reaches a key's models: the preset's OpenAI-compatible
 * endpoint, or a custom provider's base URL when it speaks OpenAI (Chat or
 * Responses) or Gemini (through LiteLLM). An Anthropic-only custom provider
 * serves threads (Claude Code) but not bot chats.
 */
export function apiKeyChatBaseUrl(key: Pick<ApiKeyView, 'provider' | 'baseUrl' | 'protocol'>): string | null {
  if (key.provider !== 'custom') return API_KEY_PRESET_ENDPOINTS[key.provider].chatBaseUrl
  return key.protocol === 'openai' || key.protocol === 'openai_responses' || key.protocol === 'gemini' ? key.baseUrl : null
}

/**
 * The Agents that can run a key's models through Mikka's unified LiteLLM model
 * gateway (decisions 2026-11-15-2000 & 2026-11-20-0530): LiteLLM translates
 * Anthropic Messages (Claude Code) and OpenAI Responses (Codex) onto any
 * OpenAI-compatible or Gemini key (OpenAI, DeepSeek, Kimi, OpenRouter, custom
 * OpenAI/Responses/Gemini). Anthropic-protocol keys serve Claude Code.
 */
export function gatewayKeyHarnesses(key: Pick<ApiKeyView, 'provider' | 'protocol' | 'responsesApi' | 'baseUrl'>): ApiKeyHarness[] {
  if (key.provider === 'custom' && (key.protocol === 'openai_responses' || key.protocol === 'gemini')) {
    return ['claude_code', 'codex']
  }
  const openaiCompatible = key.provider === 'openai' || key.provider === 'deepseek' || key.provider === 'kimi'
    || (key.provider === 'custom' && key.protocol === 'openai')
  if (!openaiCompatible) return ['claude_code']
  return key.responsesApi ? ['claude_code', 'codex'] : ['claude_code']
}

/**
 * LiteLLM routing for one BYOK run: the Agent's own protocol and host when
 * the key speaks it, never the stored protocol column. DeepSeek and Kimi
 * speak both; Claude Code must keep the Anthropic host. A Chat Completions
 * key with no Anthropic endpoint still serves Claude Code through conversion
 * (decision 2026-11-15-2000). Custom `'openai_responses'` speaks native
 * Responses API (`chatCompletionsOnly: false`); `'gemini'` routes via LiteLLM's
 * Gemini provider for both harnesses.
 */
export function liteLlmByokRoute(key: Pick<ApiKeyView, 'provider' | 'protocol' | 'responsesApi' | 'baseUrl'>, harness: ApiKeyHarness): {
  provider: 'anthropic' | 'openai' | 'gemini'
  apiBase: string
  chatCompletionsOnly: boolean
} | null {
  if (key.provider === 'custom' && key.protocol === 'gemini') {
    return key.baseUrl ? { provider: 'gemini', apiBase: key.baseUrl, chatCompletionsOnly: false } : null
  }
  if (key.provider === 'custom' && key.protocol === 'openai_responses') {
    return key.baseUrl ? { provider: 'openai', apiBase: key.baseUrl, chatCompletionsOnly: false } : null
  }
  const protocol = harness === 'codex' ? 'openai' : 'anthropic'
  if (protocol === 'openai' && !key.responsesApi) return null
  const apiBase = key.provider === 'custom'
    ? key.protocol === protocol ? key.baseUrl : null
    : API_KEY_PRESET_ENDPOINTS[key.provider].endpoints[protocol]
  if (apiBase) {
    return { provider: protocol, apiBase, chatCompletionsOnly: protocol === 'openai' && key.provider !== 'openai' }
  }
  const chat = apiKeyChatBaseUrl(key)
  if (!chat || harness !== 'claude_code') return null
  return { provider: 'openai', apiBase: chat, chatCompletionsOnly: key.provider !== 'openai' }
}

/** One credential row as the page and the model picker read it. Never the key itself. */
export interface ApiKeyView {
  id: string
  provider: ApiKeyProvider
  /** A custom provider's own name; null for the presets. */
  name: string | null
  baseUrl: string | null
  /** A custom provider's protocol. A preset can serve both protocols through its configured endpoints. */
  protocol: ApiKeyProtocol
  /** The key's last four characters. */
  last4: string
  /** What the provider's /models last answered; never a list written by Mikka. */
  models: string[]
  /** Why the last 重新获取模型 failed (401/403, or anything else); null after a good answer. */
  modelsError: 'invalid' | 'unavailable' | null
  /** Whether the key supports Responses for Codex, including conversion by LiteLLM. */
  responsesApi: boolean
  /** Request features this provider rejects, turned off (decision 2026-11-15-2000); absent means all on. */
  features?: import('./model-gateway/features').GatewayFeatures
  /** Optional validated custom HTTP headers forwarded to a custom provider's endpoints. */
  customHeaders?: Record<string, string>
  /** Verified OpenAI Trusted Access for Cyber (Daybreak) grants for this key, when refreshed (#3315). */
  daybreak?: import('./model-capabilities').DaybreakAccess
}
