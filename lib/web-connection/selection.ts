/** A self-hosted server may only issue a live capability for its own HTTPS
 * origin and base path. The cloud's separately configured gateway is unchanged. */
export function selectedLiveURLAllowed(value: string, server: string | null): boolean {
  try {
    const target = new URL(value)
    if (target.username || target.password || target.hash || !['ws:', 'wss:'].includes(target.protocol)) return false
    if (!server) return true
    const base = new URL(server)
    return target.protocol === 'wss:' && target.host === base.host
      && target.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)
  } catch { return false }
}
