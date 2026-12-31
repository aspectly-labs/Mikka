import type { LanguageModel } from 'ai'
import { hostedModelSelectionSchema, matchesSelectionScope, type HostedRuntimeSnapshot } from '../../hosted-model-selection'
import type { ForemanStreamChunk, ThreadForemanInput } from './contract'
import { createForemanStreamFlusher, ForemanStreamParser } from './stream-parser'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>

export type ReplyOnlyModelOptions = {
  onStream?: (chunks: ForemanStreamChunk[]) => Promise<void> | void
  flushIntervalMs?: number
}

export function foremanRuntime(input: ThreadForemanInput, snapshot: HostedRuntimeSnapshot): HostedRuntimeSnapshot {
  const { harness, model, effort, pro, cyberAccessProgram, serviceTier } = snapshot
  const modelSelection = hostedModelSelectionSchema.optional().parse(snapshot.modelSelection)
  if (harness !== 'ai_sdk' || !model || (modelSelection &&
    (modelSelection.modelId !== model || !matchesSelectionScope(input, modelSelection))))
    throw new Error('threadModelUnavailable')
  // Keep the admitted model, provider selection, effort and speed. Native
  // search would introduce an additional provider capability in this channel.
  return { harness, model, ...(modelSelection && { modelSelection }), ...(effort && { effort }),
    ...(pro && { pro }), ...(cyberAccessProgram && { cyberAccessProgram }), ...(serviceTier && { serviceTier }) }
}

/** Eve 1.9's outputSchema creates eve__reply. Never advertise any other
 * capability, including a tool installed by another channel. */
export function replyOnlyModel(model: Model, streamOptions?: ReplyOnlyModelOptions): Model {
  const restrict = (options: Parameters<Model['doStream']>[0]) => ({
    ...options, tools: options.tools?.filter(tool => tool.type === 'function' && tool.name === 'eve__reply'),
  })
  return {
    specificationVersion: 'v4', provider: model.provider, modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: options => model.doGenerate(restrict(options)),
    async doStream(options) {
      const result = await model.doStream(restrict(options))
      if (!streamOptions?.onStream) return result
      const parser = new ForemanStreamParser()
      const flusher = createForemanStreamFlusher(streamOptions.onStream, streamOptions.flushIntervalMs)
      const tap = new TransformStream<
        Parameters<typeof parser.consume>[0],
        Parameters<typeof parser.consume>[0]
      >({
        transform(part, controller) {
          controller.enqueue(part)
          flusher.push(parser.consume(part))
        },
        async flush() {
          flusher.push(parser.finish())
          await flusher.close()
        },
      })
      return { ...result, stream: result.stream.pipeThrough(tap as never) }
    },
  }
}
