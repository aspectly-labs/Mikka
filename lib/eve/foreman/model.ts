import type { LanguageModel } from 'ai'
import { hostedModelSelectionSchema, matchesSelectionScope, type HostedRuntimeSnapshot } from '../../hosted-model-selection'
import type { ThreadForemanInput } from './contract'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>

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
export function replyOnlyModel(model: Model): Model {
  const restrict = (options: Parameters<Model['doStream']>[0]) => ({
    ...options, tools: options.tools?.filter(tool => tool.type === 'function' && tool.name === 'eve__reply'),
  })
  return {
    specificationVersion: 'v4', provider: model.provider, modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: options => model.doGenerate(restrict(options)),
    doStream: options => model.doStream(restrict(options)),
  }
}
