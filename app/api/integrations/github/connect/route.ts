import { z } from 'zod'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { githubAuthorizeURL, githubConnectConfigured, sealGitHubSecret, startGitHubConnect } from '@/lib/github/connection'
import { GITHUB_PLUGIN_PATH, GITHUB_SETTINGS_RETURN_COOKIE, githubSettingsReturnPath } from '@/lib/github/connect-callback'
import { claimConnectIntent, isIntentToken, startLoopbackIntent } from '@/lib/github/connect-intent'
import { pool } from '@/lib/db'
import { defineRoute } from '@/lib/primitives/define-route'

const intentParamSchema = z.string().min(1).max(256)
const returnToParamSchema = z.string().min(1).max(512)

function isTrustedGitHubAuthorizeUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:'
      && parsed.origin === 'https://github.com'
      && parsed.pathname === '/login/oauth/authorize'
      && !parsed.username
      && !parsed.password
      && !parsed.hash
  } catch {
    return false
  }
}

function redirectNoStore(target: string | URL): RouteResponse {
  const response = RouteResponse.redirect(target)
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}

/**
 * Plugins → GitHub → Link GitHub: GitHub authorization for this signed-in user only.
 * From the desktop app it carries `intent`, a one-time token naming the app's
 * account (lib/github/connect-intent.ts). An app with a loopback return goes
 * straight to GitHub; for an older one the system browser must be signed in as
 * that account, and otherwise nothing is linked and both sides say so.
 */
async function handleGET(request: Request) {
  const params = new URL(request.url).searchParams
  const intentValues = params.getAll('intent')
  const duplicateIntent = intentValues.length > 1
  const rawIntent = intentValues.length === 1 ? intentValues[0] : null
  const intent = rawIntent !== null && intentParamSchema.safeParse(rawIntent).success ? rawIntent : null
  const returnToValues = params.getAll('returnTo')
  const rawReturnTo = !duplicateIntent && intentValues.length === 0 && returnToValues.length === 1 ? returnToValues[0] : null
  const settingsPath = rawReturnTo !== null && returnToParamSchema.safeParse(rawReturnTo).success
    ? githubSettingsReturnPath(rawReturnTo)
    : null

  const plugin = (reason?: string) => {
    const back = new URL(settingsPath ? withBasePath(settingsPath) : GITHUB_PLUGIN_PATH, request.url)
    if (reason) back.searchParams.set('github', 'link-failed')
    if (reason && reason !== 'failed') back.searchParams.set('reason', reason)
    if (reason === 'browser-account' && intent && isIntentToken(intent)) back.searchParams.set('intent', intent)
    return redirectNoStore(back)
  }

  if (duplicateIntent) return plugin('expired')

  let session: Awaited<ReturnType<typeof auth.api.getSession>>
  let configured: boolean
  try {
    session = await auth.api.getSession({ headers: request.headers })
    configured = await githubConnectConfigured()
  } catch {
    return plugin('failed')
  }

  // A desktop app that takes the return on its loopback: the link is for the app's
  // account whatever this browser is signed in as, so it goes straight to GitHub.
  if (rawIntent !== null && configured) {
    if (intent === null) return plugin('expired')
    try {
      const loopback = await startLoopbackIntent(pool, intent, { authorizeURL: githubAuthorizeURL, seal: sealGitHubSecret })
      if (loopback?.kind === 'github') {
        return isTrustedGitHubAuthorizeUrl(loopback.url) ? redirectNoStore(loopback.url) : plugin('failed')
      }
      if (loopback?.kind === 'expired') return plugin('expired')
    } catch {
      return plugin('failed')
    }
  }
  // The desktop opens this in the system browser, which may not be signed in yet:
  // sign in there and come back to the GitHub page, which offers to go on.
  if (!session?.user) {
    const next = settingsPath ?? ('/?section=plugins&app=github' + (isIntentToken(intent) ? `&intent=${intent}` : ''))
    return redirectNoStore(new URL(withBasePath(`/sign-in?next=${encodeURIComponent(next)}`), request.url))
  }
  if (!configured) return plugin('failed')
  if (rawIntent !== null) {
    if (intent === null) return plugin('expired')
    try {
      const claim = await claimConnectIntent(pool, intent, session.user.id)
      if (claim.kind === 'expired') return plugin('expired')
      if (claim.kind === 'otherAccount') return plugin('browser-account')
    } catch {
      return plugin('failed')
    }
  }
  try {
    const { url, state, cookie } = await startGitHubConnect(session.user.id)
    if (!isTrustedGitHubAuthorizeUrl(url)) return plugin('failed')
    const response = redirectNoStore(url)
    response.cookies.set(cookie.name, cookie.value, cookie.options)
    if (settingsPath) {
      response.cookies.set(GITHUB_SETTINGS_RETURN_COOKIE, `${state}.${settingsPath}`, cookie.options)
    }
    return response
  } catch {
    return plugin('failed')
  }
}

export const GET = defineRoute(
  {
    route: '/api/integrations/github/connect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => handleGET(request),
)

