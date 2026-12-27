import 'server-only'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { resolveAppOrigin } from '@/lib/auth-config'
import { safeAuthReturn } from '@/lib/auth-return'
import { withBasePath } from '@/lib/base-path'
import { runtimeEnv } from '@/lib/env/server'
import { completeGitHubConnect, exchangeGitHubCode, GITHUB_CALLBACK_PATH, GITHUB_CONNECT_COOKIE, githubConnectUser, unsealGitHubSecret } from './connection'
import { finishLoopbackIntent, isLoopbackState } from './connect-intent'
import { pool } from '@/lib/db'

/** Plugins → GitHub. */
export const GITHUB_PLUGIN_PATH = withBasePath('/?section=plugins&app=github')
export const GITHUB_SETTINGS_RETURN_COOKIE = 'mikka-github-settings-return'

/** The existing sign-in allowlist validates the path and its optional workspace. */
export function githubSettingsReturnPath(value: string | null): string | null {
  if (!value || value.length > 512) return null
  let path: string
  try { path = safeAuthReturn(value) } catch {
    // boundary-fallback: untrusted returnTo query or cookie strings can make new URL() throw TypeError; fail closed to null
    return null
  }
  const prefix = '/settings?'
  if (!path.startsWith(prefix)) return null
  const query = new URLSearchParams(path.slice(prefix.length))
  const section = query.get('section')
  return (section === 'integrations' || section === 'connections') && query.get('app') === 'github' ? path : null
}

function cookieValue(request: Request, name: string) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) {
      try { return decodeURIComponent(rest.join('=')) }
      catch {
        // boundary-fallback: malformed browser Cookie percent-encoding must fail closed to undefined instead of blocking the shared Better Auth callback
        return undefined
      }
    }
  }
  return undefined
}

/** Finishes a Plugins → GitHub connection that returned on the shared GitHub
 * callback; null hands every other request (including GitHub sign-in) to Better Auth. */
export async function handleGitHubConnectCallback(request: Request): Promise<Response | null> {
  const url = new URL(request.url)
  if (url.pathname !== GITHUB_CALLBACK_PATH) return null
  // A desktop link (lib/github/connect-intent.ts): its state names the link, not this browser's session.
  const state = url.searchParams.get('state')
  if (isLoopbackState(state)) {
    const code = url.searchParams.get('code')
    const finished = await finishLoopbackIntent(pool, state, code && code.length <= 512 ? code : null, { exchange: exchangeGitHubCode, unseal: unsealGitHubSecret })
    if (finished) return RouteResponse.redirect(finished.returnURL)
  }
  const starter = githubConnectUser(state, cookieValue(request, GITHUB_CONNECT_COOKIE))
  if (!state || !starter) return null
  const returnCookie = cookieValue(request, GITHUB_SETTINGS_RETURN_COOKIE)
  const returnPrefix = `${state}.`
  const settingsPath = returnCookie?.startsWith(returnPrefix) ? githubSettingsReturnPath(returnCookie.slice(returnPrefix.length)) : null
  let returnTo = GITHUB_PLUGIN_PATH
  /** Why a link failed, when the callback can tell: cancelled on GitHub, or the Mikka account changed meanwhile. */
  const done = (result: 'connected' | 'link-failed', reason?: 'cancelled' | 'account') => {
    const destination = new URL(returnTo, resolveAppOrigin(runtimeEnv()) ?? url.origin)
    if (result === 'link-failed') destination.searchParams.set('github', 'link-failed')
    if (result === 'link-failed' && reason) destination.searchParams.set('reason', reason)
    const response = RouteResponse.redirect(destination)
    const clear = { httpOnly: true, sameSite: 'lax' as const, secure: url.protocol === 'https:', path: GITHUB_CALLBACK_PATH, maxAge: 0 }
    response.cookies.set(GITHUB_CONNECT_COOKIE, '', clear)
    response.cookies.set(GITHUB_SETTINGS_RETURN_COOKIE, '', clear)
    return response
  }
  const rawCode = url.searchParams.get('code')
  const code = rawCode && rawCode.length <= 512 ? rawCode : null
  const cancelled = url.searchParams.get('error') === 'access_denied' ? 'cancelled' : undefined
  if (!code && !settingsPath) return done('link-failed', cancelled)
  try {
    const session = await auth.api.getSession({ headers: request.headers })
    if (session?.user.id !== starter) return done('link-failed', code ? 'account' : cancelled)
    if (settingsPath) returnTo = withBasePath(settingsPath)
    if (!code) return done('link-failed', cancelled)
    await completeGitHubConnect(starter, code)
    return done('connected')
  } catch {
    return done('link-failed', code ? undefined : cancelled)
  }
}
