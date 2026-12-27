/** Historical receipt identifier retained for persisted decision receipts; new calls use `mikka-decision`. */
export const LEGACY_DECISION_MODEL = 'openai/gpt-6-luna-decisions' as const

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

/** Whether a BYOK provider supports OpenAI-native Daybreak. */
export function providerSupportsOpenAIModes(provider: string): boolean {
  return provider === 'openai'
}
