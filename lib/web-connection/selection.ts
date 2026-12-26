/** A self-hosted server may only issue a live capability for its own HTTPS
 * origin and base path. The cloud's separately configured gateway is unchanged. */
export function selectedLiveURLAllowed(value: string, server: string | null): boolean {
  const target = URL.parse(value)
  if (!target || target.username || target.password || target.hash || !['ws:', 'wss:'].includes(target.protocol)) return false
  if (!server) return true
  const base = URL.parse(server)
  return Boolean(base && target.protocol === 'wss:' && target.host === base.host
    && target.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`))
}
