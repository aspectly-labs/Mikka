import { CloudServiceError } from './errors'
import { isCloudEdition } from '@/lib/edition'
import { isLoopbackHost } from '@/lib/env/hosts'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'

const DEFAULT_CLOUD_URL = 'https://app.aspectlylabs.com/mikka/cloud'
/** Community service bindings stay on the selected installation. A local dev
 * server may also run its own service in a separate loopback process. */
export function cloudServiceUrl(env: EnvMap = runtimeEnv()): string {
  try {
    const local = isCloudEdition(env) ? null : selfHostedAddress(env)
    const own = local ? `${local.origin}${local.basePath}/cloud` : DEFAULT_CLOUD_URL
    const url = new URL(env.MIKKA_CLOUD_URL || own)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))) throw new CloudServiceError('cloud_invalid_request', 'configuration')
    const base = url.href.replace(/\/$/, '')
    if (local) {
      const loopback = isLoopbackHost(new URL(local.origin).hostname) && isLoopbackHost(url.hostname)
      if (url.origin === new URL(DEFAULT_CLOUD_URL).origin || (!loopback && base !== own)) throw new CloudServiceError('cloud_invalid_request', 'configuration')
    }
    return base
  } catch (error) { if (error instanceof CloudServiceError) throw error; throw new CloudServiceError('cloud_invalid_request', 'configuration', error) }
}

export function selfHostedAddress(env: EnvMap = runtimeEnv()) {
  try {
    const url = new URL(env.BETTER_AUTH_URL ?? '')
    const basePath = env.MIKKA_BASE_PATH ?? '/mikka'
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))
      || (basePath !== '' && !/^\/(?:[A-Za-z0-9_-]+)(?:\/[A-Za-z0-9_-]+)*$/.test(basePath))) throw new CloudServiceError('cloud_invalid_request', 'configuration')
    return { origin: url.origin, basePath, redirectUri: `${url.origin}${basePath}/api/cloud/callback` }
  } catch (error) { if (error instanceof CloudServiceError) throw error; throw new CloudServiceError('cloud_invalid_request', 'configuration', error) }
}

export function cloudEndpoint(serviceUrl: string, path: string): string {
  if (!/^\/(?:[A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._-]+)*$/.test(path) || path.split('/').includes('..')) throw new CloudServiceError('cloud_invalid_request', 'protocol')
  return `${serviceUrl}${path}`
}
