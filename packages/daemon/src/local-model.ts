import { deviceForemanModel } from '@mikka/protocol'
import { z } from 'zod'

const modelPort = z.number().int().min(1024).max(65535)
export const localSettings = z.strictObject({
  model: deviceForemanModel, port: modelPort,
  models: z.array(deviceForemanModel).min(1).max(128),
}).refine(settings => settings.models.includes(settings.model))
export type LocalSettings = z.infer<typeof localSettings>

export function localModelPort(address: string) {
  const url = URL.parse(address)
  if (!url || url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
    url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname))
    throw new Error('localModelSettingsInvalid')
  const parsed = modelPort.safeParse(Number(url.port))
  if (!parsed.success) throw new Error('localModelSettingsInvalid')
  return parsed.data
}

export function localModelURL(port: number) {
  return 'http://127.0.0.1:' + modelPort.parse(port) + '/v1'
}

/** Model probes never forward headers, follow redirects or leave loopback.
 * Keep the requested model even when a server lists more than 128 names. */
export async function verifyLocalModel(model: string, port: number, signal: AbortSignal): Promise<LocalSettings> {
  let listing: { data?: { id?: unknown }[] } | null
  try {
    const response = await fetch(localModelURL(port) + '/models', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), redirect: 'error',
    })
    if (!response.ok) throw new Error('localModelUnavailable')
    listing = await response.json() as { data?: { id?: unknown }[] } | null
  } catch (error) {
    signal.throwIfAborted()
    throw new Error('localModelUnavailable', { cause: error })
  }
  if (!Array.isArray(listing?.data) || !listing.data.some(row => row?.id === model))
    throw new Error('localModelNotListed')
  const models = new Set([model])
  for (const row of listing.data) {
    if (models.size === 128) break
    const id = deviceForemanModel.safeParse(row?.id)
    if (id.success) models.add(id.data)
  }
  return localSettings.parse({ model, port, models: [...models] })
}
