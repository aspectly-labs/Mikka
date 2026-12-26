import { boundedBytes } from '@mikka/protocol/bounded-json'
import { z } from 'zod'
import { PluginError } from './contracts'
import { SecretsKeyMissingError } from '@/lib/secrets/crypto'

const headers = { 'Cache-Control': 'private, no-store' }
export function pluginUuidParam<K extends string>(params: Record<K, string>, key: K): string {
  const parsed = z.uuid().safeParse(params[key])
  if (!parsed.success) throw new PluginError('invalidPluginInput', 400)
  return parsed.data
}

export async function pluginResponse(work: () => Promise<unknown>, status = 200) {
  try { return Response.json(await work(), { status, headers }) }
  catch (error) {
    const code = error instanceof PluginError ? error.code : error instanceof SecretsKeyMissingError ? 'pluginCredentialsUnavailable' : 'pluginsUnavailable'
    return Response.json({ error: code }, { status: error instanceof PluginError ? error.status : 503, headers })
  }
}

export async function pluginBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  // Bound before JSON parsing; auth values must never enter generic log data.
  if (!request.body) throw new PluginError('invalidPluginInput', 400)
  try {
    const bytes = await boundedBytes(request.body, 16_000)
    if (!bytes) throw new PluginError('pluginInputTooLarge', 413)
    const parsed = schema.safeParse(JSON.parse(Buffer.from(bytes).toString('utf8')))
    if (!parsed.success) throw new PluginError('invalidPluginInput', 400)
    return parsed.data
  } catch (error) {
    if (error instanceof PluginError) throw error
    throw Object.assign(new PluginError('invalidPluginInput', 400), { cause: error })
  }
}
