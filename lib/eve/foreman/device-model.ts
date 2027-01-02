import { createDeviceModel } from '../../model-gateway/device'
import type { HostedRuntimeSnapshot } from '../../hosted-model-selection'
import { replyOnlyModel, type ReplyOnlyModelOptions } from './model'

export function deviceForemanModel(runtime: HostedRuntimeSnapshot | null, streamOptions?: ReplyOnlyModelOptions) {
  if (!process.connected || runtime?.harness !== 'ai_sdk' || !runtime.model || runtime.modelSelection)
    throw new Error('threadModelUnavailable')
  return replyOnlyModel(createDeviceModel(runtime.model), streamOptions)
}
