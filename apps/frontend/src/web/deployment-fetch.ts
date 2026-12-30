import { withBasePath } from '@/lib/base-path'
import { getPublicDeploymentId } from '@/lib/env/public'

const installed = Symbol.for('mikka.web.deployment-fetch')
const apiPath = withBasePath('/api/')
const versionPath = `${apiPath}version`

/** Pin API calls to the page's deployment. A removed action retires this
 * page's requests even without a pin, leaving the public version probe live.
 * Late subscribers can read the same signal after the stale-build event. */
export function installDeploymentFetch(target: Window, deploymentId = getPublicDeploymentId()): AbortSignal {
  const state = target as Window & { [installed]?: AbortSignal }
  if (state[installed]) return state[installed]
  const original = target.fetch.bind(target)
  const stale = new AbortController()
  state[installed] = stale.signal
  target.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, target.location.href)
    if (url.origin !== target.location.origin || url.pathname === versionPath) return original(input, init)
    if (stale.signal.aborted) throw new Error('App refresh required')

    const request = input instanceof Request ? input : undefined
    const callerSignal = init?.signal === undefined ? request?.signal : init.signal
    const options: RequestInit = {
      ...init,
      signal: callerSignal ? AbortSignal.any([callerSignal, stale.signal]) : stale.signal,
    }
    if (deploymentId && url.pathname.startsWith(apiPath)) {
      options.headers = new Headers(init?.headers ?? request?.headers)
      options.headers.set('x-deployment-id', deploymentId)
    }

    const response = await original(input, options)
    if (!stale.signal.aborted && response.headers.has('x-mikka-action-not-found')) {
      // Leave unsaved input intact. Never reload or replay the user's action.
      stale.abort()
      target.dispatchEvent(new Event('mikka:stale-build'))
    }
    return response
  }
  return stale.signal
}
