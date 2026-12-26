import { createHmac } from 'node:crypto'
import { isCloudEdition } from '../edition'
import { runtimeEnv } from '../env/runtime.mjs'

type Environment = Readonly<Record<string, string | undefined>>
export type GatewayConfig = { url: string; secret: string; mode: 'worker' | 'builtin' }

/** Explicit Worker configuration always wins. An incomplete override must not
 * silently send its traffic to a different gateway. */
export function gatewayConfig(env: Environment = runtimeEnv()): GatewayConfig | null {
  const worker = env.DEVICE_GATEWAY_URL
  if (!worker && (isCloudEdition(env) || env.VERCEL)) return null
  const url = URL.parse(worker || env.BETTER_AUTH_URL || '')
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
  if (worker) {
    if (!env.DEVICE_GATEWAY_PUSH_SECRET) return null
    return { url: url.origin, secret: env.DEVICE_GATEWAY_PUSH_SECRET, mode: 'worker' }
  }
  // BETTER_AUTH_URL is the canonical origin. Never duplicate the /mikka mount.
  if (!env.BETTER_AUTH_SECRET || url.pathname !== '/' || url.search || url.hash) return null
  return { url: `${url.origin}/mikka`, mode: 'builtin',
    secret: env.DEVICE_GATEWAY_PUSH_SECRET || createHmac('sha256', env.BETTER_AUTH_SECRET).update('mikka:builtin-gateway:v1').digest('hex') }
}

export function gatewayURL(config: Pick<GatewayConfig, 'url'>, path: string) {
  return new URL(`${config.url}${path}`)
}

export function builtinGatewayConfig(env: Environment = runtimeEnv()) {
  const config = gatewayConfig(env)
  return config?.mode === 'builtin' ? config : null
}
