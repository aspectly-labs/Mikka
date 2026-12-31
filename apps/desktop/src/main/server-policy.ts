import { createHash } from 'node:crypto'

export type DesktopScope = Readonly<{ serverUrl: string; ownerId: string }>
export const OFFICIAL_SERVER = 'https://app.aspectlylabs.com/mikka'
const NETWORK_SCHEMES = new Set(['https:', 'http:', 'wss:', 'ws:'])
const LOCAL_BUNDLED_SCHEMES = new Set(['mikka:', 'devtools:', 'data:', 'blob:'])

function trimTrailingSlash(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end--
  return end === value.length ? value : value.slice(0, end)
}

/** @internal */
export function isOfficialServer(serverUrl: string): boolean {
  return serverUrl === OFFICIAL_SERVER
}

/** A custom build's default and a remote edition claim do not enable first-party services. */
export function officialAccount(scope: DesktopScope | null): boolean {
  return !!scope?.ownerId && isOfficialServer(scope.serverUrl)
}

/** Official Cloud may require an update both while signed in and on the pre-login screen.
 * Self-hosted servers and an unselected (corrupt) target never trigger the official updater. */
export function allowsOfficialUpdateGate(account: DesktopScope | null, serverUrl: string, canConnect = true): boolean {
  if (!canConnect) return false
  return account ? officialAccount(account) : isOfficialServer(serverUrl)
}

export function sameAccount(a: DesktopScope | null, b: DesktopScope | null): boolean {
  return !!a && !!b && a.serverUrl === b.serverUrl && a.ownerId === b.ownerId
}

/** Keep a user's native preferences through reauthentication without exposing email or host in filenames. */
export function accountFile(file: string, scope: DesktopScope): string {
  const key = createHash('sha256').update(JSON.stringify([scope.serverUrl, scope.ownerId])).digest('hex')
  return `${file}.${key}`
}

/** Self-hosted media and live tickets stay under the selected origin and base path. */
export function serverDestination(scope: DesktopScope | null, url: URL): boolean {
  if (!scope || url.username || url.password || !NETWORK_SCHEMES.has(url.protocol)) return false
  if (officialAccount(scope)) return true
  const base = new URL(scope.serverUrl)
  const protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol
  const path = trimTrailingSlash(base.pathname)
  return protocol === base.protocol && url.host === base.host && (url.pathname === path || url.pathname.startsWith(`${path}/`))
}

/** Electron `<all_urls>` webRequest gate for the bundled renderer session: allow only
 * local renderer/browser schemes and network destinations authorized for the active account. */
export function allowBundledRequest(scope: DesktopScope | null, rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl)
  if (!parsed) return false
  if (LOCAL_BUNDLED_SCHEMES.has(parsed.protocol)) return true
  return serverDestination(scope, parsed)
}
