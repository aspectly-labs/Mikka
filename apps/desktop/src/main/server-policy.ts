import { createHash } from 'node:crypto'

export type DesktopScope = Readonly<{ serverUrl: string; ownerId: string }>
export const OFFICIAL_SERVER = 'https://app.aspectlylabs.com/mikka'

/** A custom build's default and a remote edition claim do not enable first-party services. */
export function officialAccount(scope: DesktopScope | null): boolean {
  return !!scope?.ownerId && scope.serverUrl === OFFICIAL_SERVER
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
  if (!scope || url.username || url.password) return false
  if (officialAccount(scope)) return true
  const base = new URL(scope.serverUrl)
  const protocol = url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol
  const path = base.pathname.replace(/\/$/, '')
  return protocol === base.protocol && url.host === base.host && (url.pathname === path || url.pathname.startsWith(`${path}/`))
}
