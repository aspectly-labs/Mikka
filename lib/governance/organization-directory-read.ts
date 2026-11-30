import 'server-only'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import * as schema from '@/lib/db/workspace-schema'
import { cancelMailboxBackend } from '@/lib/mailbox-pg-cancel'
import { waitForMailboxGuard } from '@/lib/mailbox-transaction-guard'
import { remainingRequestBudget, requestBudgetSignal, type RequestBudget } from '@/lib/request-budget'
import { workspacePool } from '@/lib/workspace-db'

type DirectoryDatabase = Pick<NodePgDatabase<typeof schema>, 'select'>

/** Own only the organizations GET checkout. Reads elsewhere keep their own transaction semantics. */
export async function readOrganizationDirectory<T>(budget: RequestBudget, read: (db: DirectoryDatabase) => Promise<T>): Promise<T> {
  const signal = requestBudgetSignal(budget)
  let owned: PoolClient | undefined
  let inFlight: Promise<void> | undefined
  let cancellation: Promise<unknown> | undefined
  let began = false
  let finished = false
  let broken = false
  const connectionLost = () => { broken = true }
  const cancel = () => {
    if (owned && inFlight && !cancellation) cancellation = cancelMailboxBackend(owned)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const client = await waitForMailboxGuard(workspacePool.connect().then(raw => {
      // The caller can leave while the pool is full. Its eventual checkout is
      // still idle and must never run this request's SQL.
      if (signal.aborted) {
        raw.release()
        signal.throwIfAborted()
      }
      owned = raw
      raw.on('error', connectionLost)
      raw.on('end', connectionLost)
      return raw
    }), signal)
    const query = async <V>(work: () => Promise<V>) => {
      signal.throwIfAborted()
      const pending = work()
      inFlight = pending.then(() => undefined, () => undefined)
      try { return await waitForMailboxGuard(pending, signal) }
      finally { if (!signal.aborted) inFlight = undefined }
    }
    await query(() => { began = true; return client.query('BEGIN READ ONLY') })
    const remaining = remainingRequestBudget(budget)
    await query(() => client.query(`SELECT set_config(settings.name,
      least(coalesce(nullif(settings.setting::int, 0), budget.ms), budget.ms)::text, true)
      FROM pg_catalog.pg_settings settings
      JOIN (VALUES ('lock_timeout', $1::int), ('statement_timeout', $2::int)) budget(name, ms)
      ON settings.name = budget.name`, [Math.min(5000, remaining), Math.min(10000, remaining)]))
    const result = await query(() => read(drizzle(client, { schema })))
    await query(() => client.query('COMMIT'))
    finished = true
    return result
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    if (owned) {
      const client = owned
      if (began && !finished && !broken) {
        const cleanupSignal = AbortSignal.timeout(2000)
        try {
          // A cancel control socket can close before the original query settles.
          await waitForMailboxGuard(Promise.all([inFlight, cancellation]), cleanupSignal)
          await waitForMailboxGuard(client.query('ROLLBACK'), cleanupSignal)
          finished = true
        } catch { broken = true }
      }
      // Discard an aborted lease even after a successful rollback. A delayed
      // cancellation must never reach a later borrower of the logical client.
      try { client.release(broken || (began && (!finished || signal.aborted))) }
      finally {
        client.off('error', connectionLost)
        client.off('end', connectionLost)
      }
    }
  }
}
