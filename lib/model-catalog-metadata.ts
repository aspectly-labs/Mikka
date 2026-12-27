/** Hosted upstream default model aliases for registered Eve Software Factory providers (#3082). */
export const EVE_FACTORY_PROVIDER_DEFAULT_MODELS = Object.freeze({
  'vercel-ai-gateway': 'vercel-ai-gateway/anthropic/claude-sonnet-4.5',
  'openrouter': 'openrouter/anthropic/claude-sonnet-4.5',
  'bedrock': 'bedrock/anthropic.claude-sonnet-4-5',
  'vertex-ai': 'vertex_ai/claude-sonnet-4-5',
} as const)

/** Historical receipt identifier retained for persisted decision receipts; new calls use `mikka-decision`. */
export const LEGACY_DECISION_MODEL = 'openai/gpt-6-luna-decisions' as const

/** Historical snapshot identifier retained for already-issued write-planning runs; new calls use `mikka-planning`. */
export const LEGACY_WRITE_PLANNING_SNAPSHOT = 'openai/gpt-6-luna' as const
/** Vercel Gateway's authorized model allocation for native search routes. */
export const MANAGED_WEB_SEARCH_MODELS = {
  responses: 'openai/gpt-6-luna',
  messages: 'anthropic/claude-haiku-5.5',
} as const

/**
 * Models supporting `reasoning.mode: "pro"` on Mikka Credits and OpenAI BYOK keys
 * (never on subscription seats). Keys match `modelKeyOf` (`vendor/bare`).
 */
export const CATALOG_PRO_MODELS: ReadonlySet<string> = new Set([
  'openai/gpt-6.2-astra', 'openai/gpt-6-astra', 'openai/gpt-6.2-sol', 'openai/gpt-6.1-sol', 'openai/gpt-6-sol',
  'openai/gpt-6-luna', 'openai/gpt-6.1-terra', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna',
])

const PROVIDER_LABS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'anthropic',
  anthropic: 'anthropic',
  codex: 'openai',
  openai: 'openai',
})

/** Canonical vendor/lab name for a known subscription or API-key provider identifier. */
export function catalogProviderLab(provider: string): string | undefined {
  return Object.hasOwn(PROVIDER_LABS, provider) ? PROVIDER_LABS[provider] : undefined
}

/** Whether a BYOK provider supports OpenAI-native Responses modes (Pro / Daybreak). */
export function providerSupportsOpenAIModes(provider: string): boolean {
  return provider === 'openai'
}
