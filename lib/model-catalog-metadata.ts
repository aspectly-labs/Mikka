/** Historical receipt identifier retained for persisted decision receipts; new calls use `mikka-decision`. */
export const LEGACY_DECISION_MODEL = 'openai/gpt-6-luna-decisions' as const

/** Whether a BYOK provider supports OpenAI-native Daybreak. */
export function providerSupportsOpenAIModes(provider: string): boolean {
  return provider === 'openai'
}
