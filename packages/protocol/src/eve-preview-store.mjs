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

// Parameterized SELECT only. Both keys and the backend PID must match the private release verifier's
// still-open read-only PostgreSQL transaction. Advisory locks are database-local and vanish on rollback.
export const previewStoreQuery = `SELECT CASE WHEN pg_backend_pid()<>$3::int AND EXISTS (
  SELECT FROM pg_catalog.pg_locks WHERE locktype='advisory' AND granted AND mode='ExclusiveLock'
  AND database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
  AND classid=$1::int::oid AND objid=$2::int::oid AND objsubid=2 AND pid=$3::int
) THEN 'verified' ELSE 'different' END AS proof`

/** Fixed Neon SQL-over-HTTPS endpoint/credentials from these Worker bindings only. Never accept a caller-provided host or SQL. */
export async function probeEvePreviewStore(env, expected, aliases, challenge, read=fetch) {
  if (!matchesEvePreviewStore(env,expected,aliases) || !Array.isArray(challenge) || challenge.length!==3 ||
      !challenge.every(n=>Number.isInteger(n) && n>0 && n<=0x7fffffff)) return false
  try {
    const direct=new URL(env.MIKKA_DATABASE_URL);direct.hostname=expected
    const response=await read('https://'+expected+'/sql',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(6000),
      headers:{'content-type':'application/json','Neon-Connection-String':direct.href,
        'Neon-Raw-Text-Output':'true','Neon-Array-Mode':'true'},
      body:JSON.stringify({query:previewStoreQuery,params:challenge})})
    if (response.status!==200)return false
    const rows=(await response.json()).rows
    return Array.isArray(rows)&&rows.length===1&&rows[0]?.length===1&&rows[0][0]==='verified'
  } catch {
    // error-cause: the original transport exception may expose the database URL or credentials.
    throw new Error('Preview database witness transport unavailable')
  }
}
