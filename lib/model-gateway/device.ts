import 'server-only'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { LOOPBACK_IPV4 } from '../env/hosts'
import { isCloudEdition } from '../edition'
import { runtimeEnv, type EnvMap } from '../env/server'

// Only the disposable, authenticated Eve child has these parameters.
// A server process cannot substitute its model or credentials for the device.
export function deviceProvider(env: EnvMap = runtimeEnv()) {
  if (env.MIKKA_DEVICE_FOREMAN !== '1') return null
  const model = env.MIKKA_LOCAL_MODEL
  const address = env.MIKKA_LOCAL_MODEL_URL ?? ''
  const url = URL.parse(address)
  if (isCloudEdition(env) || !model || !/^[\w][\w.:/-]{0,127}$/.test(model) ||
    !url || url.protocol !== 'http:' || url.hostname !== LOOPBACK_IPV4 ||
    address !== url.origin + '/v1' || Number(url.port) < 1024)
    throw new Error('device_model_configuration_invalid')
  return { model, baseURL: address }
}

export function createDeviceModel(model: string) {
  const device = deviceProvider()
  if (!device || model !== device.model) throw new Error('device_model_route_unavailable')
  return createOpenAICompatible({
    name: 'device', baseURL: device.baseURL, includeUsage: true, supportsStructuredOutputs: true,
    fetch: (url, init) => fetch(url, {
      ...init, redirect: 'error', credentials: 'omit', headers: { 'content-type': 'application/json' },
    }),
  }).chatModel(model)
}
