import type { LanguageModel } from 'ai'
import { supportedModelEfforts, type ModelRoutingEffort, type ModelSpeedMode } from './model-routing'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type CallOptions = Parameters<Model['doStream']>[0]

/** The harness family whose effort catalogue a chat model belongs to (lib/model-routing.ts). */
function familyOf(modelId: string): 'claude_code' | 'codex' {
  return /(^|\/)(gpt|o\d)/i.test(modelId) ? 'codex' : 'claude_code'
}

/**
 * The turn froze the provider's effort and speed capabilities. Keep the frozen
 * effort for unknown models, but respect the built-in catalogue for known ones.
 * Callers verify the speed tier against server metadata before passing it here.
 */
export function withModelOptions(model: Model, { effort, serviceTier }: {
  effort?: ModelRoutingEffort | null
  serviceTier?: ModelSpeedMode
}): Model {
  if (effort) {
    const id = model.modelId.split('/').pop() ?? model.modelId
    const builtin = supportedModelEfforts(id, familyOf(id))
    if (builtin.length && !builtin.includes(effort)) effort = undefined
  }
  if (!effort && !serviceTier) return model
  const anthropicFast = serviceTier === 'fast' && /(^|\/)claude/i.test(model.modelId)
  const extra: NonNullable<CallOptions['providerOptions']> = effort
    ? { openai: { reasoningEffort: effort }, openaiCompatible: { reasoningEffort: effort }, anthropic: { effort } }
    : {}
  if (serviceTier) {
    const tier = serviceTier === 'ultrafast' ? 'ultrafast' : 'priority'
    extra.openai = { ...extra.openai, serviceTier: tier }
    extra.openaiCompatible = { ...extra.openaiCompatible, service_tier: tier }
    if (serviceTier === 'fast') extra.anthropic = { ...extra.anthropic, speed: 'fast' }
  }
  const merge = (options: CallOptions): CallOptions => {
    const providerOptions = { ...options.providerOptions }
    for (const [key, value] of Object.entries(extra)) providerOptions[key] = { ...value, ...providerOptions[key] }
    if (!anthropicFast) return { ...options, providerOptions }
    const existing = options.headers?.['anthropic-beta']
    const beta = !existing
      ? 'fast-mode-2026-02-01'
      : existing.split(',').map(part => part.trim()).includes('fast-mode-2026-02-01')
        ? existing
        : `${existing},fast-mode-2026-02-01`
    return { ...options, providerOptions, headers: { ...options.headers, 'anthropic-beta': beta } }
  }
  return {
    specificationVersion: 'v4', provider: model.provider, modelId: model.modelId, supportedUrls: model.supportedUrls,
    doStream: options => model.doStream(merge(options)),
    doGenerate: options => model.doGenerate(merge(options)),
  }
}
