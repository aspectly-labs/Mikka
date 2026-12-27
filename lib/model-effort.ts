import type { LanguageModel } from 'ai'
import type { ModelRoutingEffort } from './model-routing'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type CallOptions = Parameters<Model['doStream']>[0]

/** Apply the frozen effort. Paid speed is enforced at the transport boundary. */
export function withModelOptions(model: Model, { effort }: { effort?: ModelRoutingEffort | null }): Model {
  if (!effort) return model
  const merge = (options: CallOptions): CallOptions => ({
    ...options,
    providerOptions: {
      ...options.providerOptions,
      openai: { reasoningEffort: effort, ...options.providerOptions?.openai },
      openaiCompatible: { reasoningEffort: effort, ...options.providerOptions?.openaiCompatible },
      anthropic: { effort, ...options.providerOptions?.anthropic },
    },
  })
  return {
    specificationVersion: 'v4', provider: model.provider, modelId: model.modelId, supportedUrls: model.supportedUrls,
    doStream: options => model.doStream(merge(options)),
    doGenerate: options => model.doGenerate(merge(options)),
  }
}
