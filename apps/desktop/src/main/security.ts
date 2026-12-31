// Pure URL policy for the shell. Every navigation and external open goes
// through here, so a renderer bug cannot turn into a privileged navigation.

import { normalizedRendererPath, RENDERER_ORIGIN, RENDERER_URL } from './bundled-policy'
import { OFFICIAL_SERVER } from './server-policy'

export type NavigationDecision = 'allow' | 'deny'

function rendererOrigin(url: URL | null): string | null {
  if (!url || url.username || url.password) return null
  return `${url.protocol}//${url.host}` === RENDERER_ORIGIN ? RENDERER_ORIGIN : null
}

function httpOrigin(url: URL | null): string | null {
  if (!url || url.username || url.password) return null
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
}

function sameRendererUrl(candidate: string, appUrl: string): URL | null {
  const url = URL.parse(candidate)
  const origin = rendererOrigin(url)
  return origin && origin === rendererOrigin(URL.parse(appUrl)) ? url : null
}

function rendererPage(url: URL): boolean {
  const path = normalizedRendererPath(url.pathname)
  return path !== null && !/^\/(?:api|assets)(?:\/|$)/.test(path)
}

/** True only for a bundled `mikka://app` renderer page. */
export function isTrustedFrame(frameUrl: string | undefined, appUrl: string): boolean {
  const frame = frameUrl && sameRendererUrl(frameUrl, appUrl)
  return !!frame && rendererPage(frame)
}

export function trustedIpcSender(frame: { url: string; parent: unknown } | null, appUrl: string): boolean {
  return frame !== null && frame.parent === null && isTrustedFrame(frame.url, appUrl)
}

/**
 * `allow` keeps the navigation in the bundled renderer: only `mikka://app`.
 * External clicks arrive through the isolated preload (`ACTIVATE_LINK`).
 * A redirect or `window.open` carries no proof of a click and is denied.
 * Third-party sign-in (Google, GitHub) runs in the system browser.
 */
export function navigationDecision(
  candidate: string,
  appUrl: string
): NavigationDecision {
  const target = sameRendererUrl(candidate, appUrl)
  // The bundled root redirects to /mikka but has no IPC privileges itself.
  if (target) return target.pathname === '/' || rendererPage(target) ? 'allow' : 'deny'
  return 'deny'
}

/** The URL handed to `shell.openExternal`, or null when it is not safe to open. */
function externalUrl(candidate: string): string | null {
  if (!candidate || candidate.length > 2_048) return null
  const url = URL.parse(candidate)
  if (!url || url.username || url.password) return null
  return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:' ? url.href : null
}

/** Linear-time replacement for trailing repeated-character regexes (avoids ReDoS). */
export function trimTrailingChar(value: string, char: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === char) end--
  return end === value.length ? value : value.slice(0, end)
}

/** The app-origin URL handed to `shell.openExternal` for OAuth or server web pages, or null. */
export function appExternalUrl(candidate: string, appUrl: string): string | null {
  const url = URL.parse(candidate)
  const origin = httpOrigin(url)
  if (!url || !origin || origin !== httpOrigin(URL.parse(appUrl))) return null
  const path = trimTrailingChar(new URL(appUrl).pathname, '/')
  return url.pathname === path || url.pathname.startsWith(`${path}/`) ? url.href : null
}

const officialDomain = new URL(OFFICIAL_SERVER).hostname.replace(/^app\./, '')

/** A user may follow a link outside Mikka without adding its origin to the
 * app's network policy. Mikka links still belong to the selected server. */
export function activatedExternalUrl(candidate: unknown, server: string, signedIn: boolean): string | null {
  const target = typeof candidate === 'string' && externalUrl(candidate)
  if (!target || (!signedIn && target !== `${server}/forgot-password`)) return null
  const host = trimTrailingChar(new URL(target).hostname, '.')
  if (server !== OFFICIAL_SERVER && (host === officialDomain || host.endsWith(`.${officialDomain}`))) return null
  return host === new URL(server).hostname ? appExternalUrl(target, server) : target
}

/**
 * Validates a notification target (internal relative path or `mikka://app/mikka/...`)
 * and returns both the canonical relative `href` and the internal `mikka://app/mikka/...`
 * deep-link. Rejects all external URLs, protocol-relative URLs, `/api` or `/assets` paths,
 * control characters, and traversal sequences.
 */
export function resolveNotificationDeepLink(candidate: unknown): { href: string; deepLink: string } | null {
  if (typeof candidate !== 'string' || !candidate || candidate.length > 2_048) return null
  // oxlint-disable-next-line no-control-regex -- Reject NUL, controls, whitespace and backslashes in deep-links.
  if (/[\\\x00-\x20\x7f]/.test(candidate)) return null

  let rawPathAndTail: string
  if (candidate.startsWith(`${RENDERER_ORIGIN}/`)) {
    const parsed = URL.parse(candidate)
    if (!parsed || parsed.protocol !== 'mikka:' || parsed.host !== 'app' || parsed.username || parsed.password) return null
    rawPathAndTail = candidate.slice(RENDERER_ORIGIN.length)
  } else if (candidate.startsWith('/') && !candidate.startsWith('//')) {
    rawPathAndTail = `/mikka${candidate}`
  } else {
    return null
  }

  const normalized = normalizedRendererPath(rawPathAndTail)
  if (normalized === null || /^\/(?:api|assets)(?:\/|$)/.test(normalized)) return null
  const tailIndex = rawPathAndTail.search(/[?#]/)
  const tail = tailIndex === -1 ? '' : rawPathAndTail.slice(tailIndex)
  const href = `${normalized}${tail}`
  return { href, deepLink: `${RENDERER_URL}${href}` }
}
