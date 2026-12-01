/**
 * 「模型与订阅」: the API key providers a person can add, and the shape the
 * page, the model picker and the run injection share (orchestration.md § 1,
 * § 3, § 6). An Agent talks one protocol: Claude Code the Anthropic one, Codex
 * the OpenAI one. A preset provider serves every protocol its official API
 * speaks (DeepSeek and Kimi speak both, so one key runs on both Agents; Alex,
 * 2026-11-02); a custom provider serves the one protocol the person picked.
 */
import { z } from 'zod'

export const API_KEY_PRESETS = ['anthropic', 'openai', 'deepseek', 'kimi'] as const
export type ApiKeyPreset = (typeof API_KEY_PRESETS)[number]
export type ApiKeyProvider = ApiKeyPreset | 'custom'
export const API_KEY_PROTOCOLS = ['anthropic', 'openai', 'openai_responses', 'gemini'] as const
export type ApiKeyProtocol = (typeof API_KEY_PROTOCOLS)[number]
export type ApiKeyHarness = 'claude_code' | 'codex'

export const MAX_CUSTOM_HEADERS = 20
export const MAX_CUSTOM_HEADER_NAME_BYTES = 128
export const MAX_CUSTOM_HEADER_VALUE_BYTES = 2048
export const MAX_CUSTOM_HEADERS_TOTAL_BYTES = 16 * 1024

/** Hop-by-hop and security/auth/proxy headers that custom providers may never set. */
export const BLOCKED_CUSTOM_HEADERS: ReadonlySet<string> = new Set([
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

/** Validates optional custom HTTP headers for a custom API key provider. Never logs values. */
export const customHeadersSchema = z.record(z.string(), z.string()).superRefine((headers, ctx) => {
  const entries = Object.entries(headers)
  if (entries.length > MAX_CUSTOM_HEADERS) {
    ctx.addIssue({ code: 'custom', message: 'too_many_custom_headers' })
    return
  }
  const seen = new Set<string>()
  let totalBytes = 0
  for (const [rawName, value] of entries) {
    const name = rawName.trim()
    if (!name || !HEADER_NAME_PATTERN.test(name)) {
      ctx.addIssue({ code: 'custom', path: [rawName], message: 'invalid_header_name' })
      continue
    }
    const lower = name.toLowerCase()
    if (BLOCKED_CUSTOM_HEADERS.has(lower)) {
      ctx.addIssue({ code: 'custom', path: [rawName], message: 'blocked_header_name' })
      continue
    }
    if (seen.has(lower)) {
      ctx.addIssue({ code: 'custom', path: [rawName], message: 'duplicate_header_name' })
      continue
    }
    seen.add(lower)
    const nameBytes = utf8Bytes(name)
    const valueBytes = utf8Bytes(value)
    if (nameBytes > MAX_CUSTOM_HEADER_NAME_BYTES) {
      ctx.addIssue({ code: 'custom', path: [rawName], message: 'header_name_too_long' })
      continue
    }
    if (!HEADER_VALUE_PATTERN.test(value) || valueBytes > MAX_CUSTOM_HEADER_VALUE_BYTES) {
      ctx.addIssue({ code: 'custom', path: [rawName], message: 'invalid_header_value' })
      continue
    }
    totalBytes += nameBytes + valueBytes
  }
  if (totalBytes > MAX_CUSTOM_HEADERS_TOTAL_BYTES) {
    ctx.addIssue({ code: 'custom', message: 'custom_headers_too_large' })
  }
}).transform(headers => {
  const normalized: Record<string, string> = {}
  for (const [rawName, value] of Object.entries(headers)) {
    normalized[rawName.trim()] = value
  }
  return normalized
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

/**
 * Effective protocol for display/routing when reading legacy stored rows:
 * `protocol: 'openai'` with `responsesApi: true` maps cleanly to `'openai_responses'`.
 */
export function effectiveApiKeyProtocol(key: Pick<ApiKeyView, 'protocol' | 'responsesApi'>): ApiKeyProtocol {
  if (key.protocol === 'openai' && key.responsesApi) return 'openai_responses'
  return key.protocol
}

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

/** The Agent that speaks a protocol: Codex the OpenAI ones, Claude Code the Anthropic one (§ 3). */
export const protocolHarness = (protocol: ApiKeyProtocol): ApiKeyHarness =>
  protocol === 'openai' || protocol === 'openai_responses' ? 'codex' : 'claude_code'

/** The protocols a key serves: every one its preset's API speaks, or the custom provider's one. Anthropic first. */
export function apiKeyProtocols(key: Pick<ApiKeyView, 'provider' | 'protocol'>): ApiKeyProtocol[] {
  if (key.provider === 'custom') return [key.protocol]
  const endpoints = API_KEY_PRESET_ENDPOINTS[key.provider].endpoints
  return (['anthropic', 'openai'] as const).filter(protocol => endpoints[protocol])
}

/** The key fields that decide which Agents it serves. */
export type ApiKeyAgentFields = Pick<ApiKeyView, 'provider' | 'protocol' | 'responsesApi'>

/**
 * The protocols an Agent can run a key on natively: Codex runs on the Responses API
 * only, so an OpenAI-protocol custom provider without it serves bot chats
 * (Chat Completions) but not Codex. Gemini runs through LiteLLM, not natively.
 */
const agentProtocols = (key: ApiKeyAgentFields) => apiKeyProtocols(key).filter(protocol =>
  protocol !== 'gemini' && (protocol !== 'openai' || key.responsesApi))

/** The Agents that can run a key's models natively (Claude Code first). */
export const apiKeyHarnesses = (key: ApiKeyAgentFields): ApiKeyHarness[] => agentProtocols(key).map(protocolHarness)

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

/** What one Agent talks to with this key, or null when the key does not serve that Agent. */
export function apiKeyEndpoint(key: ApiKeyAgentFields & Pick<ApiKeyView, 'baseUrl'>, harness: ApiKeyHarness): { protocol: ApiKeyProtocol; baseUrl: string } | null {
  const protocol = agentProtocols(key).find(item => protocolHarness(item) === harness)
  if (!protocol) return null
  const baseUrl = key.provider === 'custom' ? key.baseUrl : API_KEY_PRESET_ENDPOINTS[key.provider].endpoints[protocol]
  return baseUrl ? { protocol, baseUrl } : null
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
export function liteLlmByokRoute(key: ApiKeyAgentFields & Pick<ApiKeyView, 'baseUrl'>, harness: ApiKeyHarness): {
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
  const endpoint = apiKeyEndpoint(key, harness)
  if (endpoint) {
    const anthropic = endpoint.protocol === 'anthropic'
    return {
      provider: anthropic ? 'anthropic' : 'openai',
      apiBase: endpoint.baseUrl,
      chatCompletionsOnly: !anthropic && key.provider !== 'openai',
    }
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
  /** A custom provider's protocol. A preset's is stored but not used: it serves `apiKeyProtocols`. */
  protocol: ApiKeyProtocol
  /** The key's last four characters. */
  last4: string
  /** What the provider's /models last answered; never a list written by Mikka. */
  models: string[]
  /** Why the last 重新获取模型 failed (401/403, or anything else); null after a good answer. */
  modelsError: 'invalid' | 'unavailable' | null
  /** Whether the OpenAI endpoint serves the Responses API, which Codex runs on. Probed for custom providers only; presets serve it. */
  responsesApi: boolean
  /** Request features this provider rejects, turned off (decision 2026-11-15-2000); absent means all on. */
  features?: import('./model-gateway/features').GatewayFeatures
  /** Optional validated custom HTTP headers forwarded to a custom provider's endpoints. */
  customHeaders?: Record<string, string>
  /** Verified OpenAI Trusted Access for Cyber (Daybreak) grants for this key, when refreshed (#3315). */
  daybreak?: import('./model-capabilities').DaybreakAccess
}
