import { LOCALHOST_HOSTNAME, LOOPBACK_IPV4 } from '@mikka/protocol/host-constants'

/** The nonce the desktop stores before sending the person to the browser. */
const DESKTOP_AUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/** Native clients can omit browser headers. If supplied, both headers must
 * describe this deployment; a configured hostname never broadens this check. */
export function desktopSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== new URL(request.url).origin) return false
  const site = request.headers.get('sec-fetch-site')
  return site === null || site === 'same-origin' || site === 'none'
}

export function desktopAuthState(value: unknown): string | null {
  return typeof value === 'string' && DESKTOP_AUTH_STATE_PATTERN.test(value) ? value : null
}

/** A loopback callback the Electron main process is listening on. */
export function desktopLoopbackCallback(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' || (url.hostname !== LOOPBACK_IPV4 && url.hostname !== LOCALHOST_HOSTNAME) || !url.port) return null
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/auth/callback') return null
    // Callers may send either loopback name; the Electron listener binds 127.0.0.1.
    url.hostname = LOOPBACK_IPV4
    return `${url.origin}${url.pathname}`
  } catch {
    return null
  }
}

/** A PKCE-style S256 challenge: base64url(sha256(verifier)), 43 characters. */
const DESKTOP_AUTH_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
/** The verifier the desktop keeps; RFC 7636 allows 43-128 unreserved characters. */
const DESKTOP_AUTH_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/
/** The one-time code the loopback receives instead of a sign-in token. */
const DESKTOP_AUTH_CODE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

/** How long a signed-out desktop has to finish OAuth in the browser. */
export const DESKTOP_AUTH_PENDING_TTL_MS = 10 * 60_000
/** How long the desktop has to trade the code once the browser binds the row. */
export const DESKTOP_AUTH_EXCHANGE_TTL_MS = 60_000

export function desktopAuthChallenge(value: unknown): string | null {
  return typeof value === 'string' && DESKTOP_AUTH_CHALLENGE_PATTERN.test(value) ? value : null
}

export function desktopAuthVerifier(value: unknown): string | null {
  return typeof value === 'string' && DESKTOP_AUTH_VERIFIER_PATTERN.test(value) ? value : null
}

export function desktopAuthCode(value: unknown): string | null {
  return typeof value === 'string' && DESKTOP_AUTH_CODE_PATTERN.test(value) ? value : null
}
