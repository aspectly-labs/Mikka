import 'server-only'
import { pool } from '@/lib/db'

/** Per-account in-process queue so overlapping seat changes serialize without holding DB locks across Stripe I/O. */
const inFlightByAccount = new Map<string, Promise<void>>()

export async function serializeAccountSync<T>(accountWorkspaceId: string, work: () => Promise<T>): Promise<T> {
  const prior = inFlightByAccount.get(accountWorkspaceId)
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  inFlightByAccount.set(accountWorkspaceId, current)
  if (prior) await prior
  try {
    return await work()
  } finally {
    release()
    if (inFlightByAccount.get(accountWorkspaceId) === current) {
      inFlightByAccount.delete(accountWorkspaceId)
    }
  }
}

/** Cross-process session advisory lock on APP DB so concurrent processes never race Stripe updates for the same billing account. */
export async function withCrossProcessSeatSyncLock<T>(
  accountWorkspaceId: string,
  work: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const [{ Pool }, { directPoolOptions }] = await Promise.all([
    import('pg'),
    import('../../scripts/postgres-connection.mjs'),
  ])
  const sessions = new Pool({
    ...directPoolOptions(pool.options),
    max: 1,
    connectionTimeoutMillis: 5_000,
    application_name: 'mikka-seat-sync',
  })
  let client: import('pg').PoolClient | undefined
  try {
    client = await sessions.connect()
    client.on('error', () => {})
    sessions.on('error', () => {})
    const locked = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',
      [`billing-seat-sync:${accountWorkspaceId}`],
    )
    if (!locked.rows[0]?.locked) return { acquired: false }
    return { acquired: true, value: await work() }
  } finally {
    if (client) {
      try { await client.end() } finally { client.release(true) }
    }
    await sessions.end().catch(() => {
      // boundary-fallback: temporary advisory-lock pg Pool teardown must not mask primary lock or sync errors
    })
  }
}
