// Pure URL policy for the shell. Every navigation and external open goes
// through here, so a renderer bug cannot turn into a privileged navigation.

import { normalizedRendererPath, RENDERER_ORIGIN } from './bundled-policy'
import { OFFICIAL_SERVER } from './server-policy'

export type NavigationDecision = 'allow' | 'external' | 'deny'

function appOrigin(url: URL | null): string | null {
  if (!url || url.username || url.password) return null
  if (`${url.protocol}//${url.host}` === RENDERER_ORIGIN) return RENDERER_ORIGIN
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
}

function sameAppUrl(candidate: string, appUrl: string): URL | null {
  const url = URL.parse(candidate)
  const origin = appOrigin(url)
  return origin && origin === appOrigin(URL.parse(appUrl)) ? url : null
}

function rendererPage(url: URL): boolean {
  if (url.protocol !== 'mikka:') return true
  const path = normalizedRendererPath(url.pathname)
  return path !== null && !/^\/(?:api|assets)(?:\/|$)/.test(path)
}

/** True only for the app's own origin and, when bundled, a renderer page. */
export function isTrustedFrame(frameUrl: string | undefined, appUrl: string): boolean {
  const frame = frameUrl && sameAppUrl(frameUrl, appUrl)
  return !!frame && rendererPage(frame)
}

export function trustedIpcSender(frame: { url: string; parent: unknown } | null, appUrl: string): boolean {
  return frame !== null && frame.parent === null && isTrustedFrame(frame.url, appUrl)
}

/**
 * `allow` keeps the navigation in the renderer: only the app's own origin.
 * Only the hosted development page may trigger external navigation. Bundled
 * clicks arrive through the isolated preload. A redirect or window.open
 * carries no proof of a click. Third-party sign-in (Google, GitHub) must
 * run in the system browser: embedded webviews are not an allowed OAuth
 * user-agent for those providers.
 */
export function navigationDecision(
  candidate: string,
  appUrl: string
): NavigationDecision {
  const target = sameAppUrl(candidate, appUrl)
  // The bundled root redirects to /mikka but has no IPC privileges itself.
  if (target) return target.pathname === '/' || rendererPage(target) ? 'allow' : 'deny'
  const origin = appOrigin(URL.parse(appUrl))
  return origin && origin !== RENDERER_ORIGIN && externalUrl(candidate) ? 'external' : 'deny'
}

/** The URL handed to `shell.openExternal`, or null when it is not safe to open. */
export function externalUrl(candidate: string): string | null {
  if (!candidate || candidate.length > 2_048) return null
  const url = URL.parse(candidate)
  if (!url || url.username || url.password) return null
  return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:' ? url.href : null
}

/** The app-origin URL handed to `shell.openExternal` for OAuth, or null. */
export function appExternalUrl(candidate: string, appUrl: string): string | null {
  const url = sameAppUrl(candidate, appUrl)
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null
  const path = new URL(appUrl).pathname.replace(/\/+$/, '')
  return url.pathname === path || url.pathname.startsWith(`${path}/`) ? url.href : null
}

const officialDomain = new URL(OFFICIAL_SERVER).hostname.replace(/^app\./, '')

/** A user may follow a link outside Mikka without adding its origin to the
 * app's network policy. Mikka links still belong to the selected server. */
export function activatedExternalUrl(candidate: unknown, server: string, signedIn: boolean): string | null {
  const target = typeof candidate === 'string' && externalUrl(candidate)
  if (!target || (!signedIn && target !== `${server}/forgot-password`)) return null
  const host = new URL(target).hostname.replace(/\.+$/, '')
  if (server !== OFFICIAL_SERVER && (host === officialDomain || host.endsWith(`.${officialDomain}`))) return null
  return host === new URL(server).hostname ? appExternalUrl(target, server) : target
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,512}$/
const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/** The nonce the renderer stored before asking for a loopback listener. */
export function desktopAuthState(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 128 && STATE_PATTERN.test(value) ? value : null
}

/**
 * Builds the in-app page that exchanges a one-time token for the web session.
 * The token/state/next come from the loopback callback, never from a custom
 * URL scheme; only a bounded token/state and an in-app `next` path are
 * accepted.
 */
export function desktopAuthFinishUrl(token: unknown, state: unknown, next: unknown, appUrl: string): string | null {
  if (typeof token !== 'string' || token.length > 512 || !TOKEN_PATTERN.test(token)) return null
  const nonce = desktopAuthState(state)
  if (!nonce) return null
  const target = typeof next === 'string' ? next : '/'
  if (target.length > 2_048 || !target.startsWith('/') || target.startsWith('//') || target.includes('\\') || target.includes('#')) return null
  const app = URL.parse(appUrl)
  if (!app || URL.parse(target, app)?.origin !== app.origin) return null
  const finish = new URL(`${appUrl.replace(/\/$/, '')}/api/desktop/finish`)
  // The value is the one-time exchange code, not a sign-in token.
  finish.hash = new URLSearchParams({ code: token, state: nonce, next: target }).toString()
  return finish.href
}
