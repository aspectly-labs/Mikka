import { meetsMinimumVersion } from '@mikka/protocol/version'
import { withBasePath } from '@/lib/base-path'
import { getPublicBuild } from './env/public.ts'

/** Inlined at build time (apps/frontend/vite.config.mjs, apps/api/nitro.config.ts); empty without one. */
export const APP_BUILD = getPublicBuild()

const refreshAbort = new AbortController()
export const pageRefreshSignal = () => refreshAbort.signal
export const pageNeedsRefresh = () => refreshAbort.signal.aborted
export function markPageNeedsRefresh(target?: Pick<Window, 'dispatchEvent'>) {
  if (pageNeedsRefresh()) return
  refreshAbort.abort()
  target?.dispatchEvent(new Event(STALE_BUILD_EVENT))
}

/** The RPC endpoint answers an action this server no longer has with this response header (lib/desktop-rpc/handler.ts). */
export const ACTION_NOT_FOUND_HEADER = 'x-mikka-action-not-found'

/** Raised when a removed action retires this page’s requests. */
export const STALE_BUILD_EVENT = 'mikka:stale-build'

/**
 * Watches window.fetch, which every server action goes through, for a removed
 * action, however its caller handles the error. Installed from
 * instrumentation-client.ts so it is in place before any component calls one.
 */
export function watchRemovedActions(target: Window) {
  const original = target.fetch.bind(target)
  target.fetch = async (...args: Parameters<typeof fetch>) => {
    const input = args[0]
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, target.location.href)
    const business = url.origin === target.location.origin && url.pathname !== withBasePath('/api/version')
    if (business && pageNeedsRefresh()) throw new Error('App refresh required')
    const callerSignal = args[1]?.signal ?? (input instanceof Request ? input.signal : undefined)
    const init = business ? { ...args[1], signal: callerSignal ? AbortSignal.any([callerSignal, pageRefreshSignal()]) : pageRefreshSignal() } : args[1]
    const response = await original(input, init)
    if (business && response.headers.has(ACTION_NOT_FOUND_HEADER)) {
      // Retire the old request stream, not the page. A background response must
      // never discard unsaved input by reloading or replaying the user's action.
      markPageNeedsRefresh(target)
    }
    return response
  }
}

/**
 * The oldest desktop app the server still serves (ADR 0011's MIN_CLIENT_VERSION),
 * or null when unset or not a valid version.
 */
export function minDesktopVersion(value: string | undefined): string | null {
  const version = value?.trim()
  if (!version) return null
  try {
    meetsMinimumVersion('0.0.0', version)
    return version
  } catch {
    return null
  }
}

/** True when this desktop build is older than the server's minimum. */
export function desktopBelowMinimum(appVersion: string | undefined, minimum: unknown): boolean {
  if (typeof minimum !== 'string' || !appVersion || minDesktopVersion(minimum) === null) return false
  return !meetsMinimumVersion(appVersion, minimum)
}

