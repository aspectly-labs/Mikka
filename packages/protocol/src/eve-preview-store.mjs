/** Private Worker RPC qualification only. No URL, secret, branch label or HTTP route
 * is returned. The caller later checks the exact live Neon branch independently.
 * Probe only the already configured endpoint: callers cannot test candidate names. */
export function matchesEvePreviewStore(env, expected, keys) {
  if (env.MIKKA_DEPLOYMENT_STAGE !== 'preview' || typeof expected !== 'string' ||
      !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(expected) || expected.includes('-pooler.')) return false
  return keys.every(key => {
    const value = env[key]
    if (typeof value !== 'string' || !URL.canParse(value)) return false
    const url = new URL(value)
    return ['postgres:', 'postgresql:'].includes(url.protocol) &&
      (url.hostname === expected || url.hostname === expected.replace('.', '-pooler.')) &&
      url.pathname === '/mikka_staging' && (!url.port || url.port === '5432') &&
      Boolean(url.username && url.password && !url.hash) && url.searchParams.getAll('sslmode').length === 1 &&
      ['require','verify-ca','verify-full'].includes(url.searchParams.get('sslmode')) &&
      [...url.searchParams.keys()].every(name => name === 'sslmode' || name === 'channel_binding')
  })
}
