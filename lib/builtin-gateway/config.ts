import { createHmac } from 'node:crypto'
import { isCloudEdition } from '../edition'
import { isLoopbackHost } from '../env/hosts'
import { runtimeEnv } from '../env/runtime.mjs'

type Environment = Readonly<Record<string, string | undefined>>
export type GatewayConfig = { url: string; secret: string; mode: 'worker' | 'builtin' }

/** Community traffic stays on the installation's own mounted gateway.
 * Hosted Workers require the cloud edition. A local sidecar without a
 * configured web installation can use loopback during development. */
export function gatewayConfig(env: Environment = runtimeEnv()): GatewayConfig | null {
  const cloud = isCloudEdition(env)
  const worker = cloud || !env.BETTER_AUTH_URL
  if (!worker && env.VERCEL) return null
  const url = URL.parse((worker ? env.DEVICE_GATEWAY_URL : env.BETTER_AUTH_URL) || '')
  if (!url || url.username || url.password || url.search || url.hash) return null
  const loopback = isLoopbackHost(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null
  if (worker) {
    if (!env.DEVICE_GATEWAY_PUSH_SECRET || (!cloud && !loopback)) return null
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
