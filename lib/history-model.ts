import { deviceForemanModel } from '@mikka/protocol/device'
import { maskCredentials } from './secrets/mask'

// Only a model slug may enter an assistant message. In particular, a picker
// route can fit the model syntax while naming a private account or device.
const route = /^(?:apikey|api_key|byok|subscription|device|credits|connection|account|binding|route):/i
const identifier = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{32,}/i
const credential = /(?:^|[/:])(?:sk[-_]|ph[cx]_|gh[pousr]_|github_pat_)/i
const modelSlug = /^(?:[\w][\w.-]*\/)?[\w][\w.-]*(?::[\w][\w.-]*)?$/

export function historyModelLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const model = deviceForemanModel.safeParse(value).data
  if (!model || !modelSlug.test(model) || /\.(?:gguf|safetensors|onnx|bin|ckpt|pt)$/i.test(model)
    || route.test(model) || identifier.test(model) || credential.test(model)
    || /^(?:unknown|none|default|auto|null|undefined|n\/a)$/i.test(model) || maskCredentials(model) !== model) return
  return model
}
