import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { applyExecutionDeadline } from '@/lib/db/execution-deadline'
import { cancelMailboxBackend } from '@/lib/mailbox-pg-cancel'
import { waitForMailboxGuard } from '@/lib/mailbox-transaction-guard'
import { requestBudgetSignal, type RequestBudget } from '@/lib/request-budget'
import { workspacePool } from '@/lib/workspace-db'
import { joinSettlement } from './primitives/cleanup'
import { publishDiagnosticError } from './primitives/diagnostics'

/** A short read using one owned Workspace checkout, released before returning any result. */
export async function readBoundedWorkspace<T>(
  budget: RequestBudget,
  read: (client: PoolClient) => Promise<T>,
  onUnconfirmedCleanup?: () => void,
): Promise<T> {
  return readBoundedPostgres(workspacePool, budget, read, onUnconfirmedCleanup)
}

/** Own the checkout until the bounded read and its transaction settle. */
export async function readBoundedPostgres<T>(
  pool: Pick<Pool, 'connect'>,
  budget: RequestBudget,
  read: (client: PoolClient) => Promise<T>,
  onUnconfirmedCleanup?: () => void,
  options?: { isolation?: 'repeatable read' },
): Promise<T> {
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
    const client = await waitForMailboxGuard(pool.connect().then(raw => {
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
      inFlight = joinSettlement(pending, error => publishDiagnosticError('workspace-read-budget.inFlight', error))
      try { return await waitForMailboxGuard(pending, signal) }
      finally { if (!signal.aborted) inFlight = undefined }
    }
    await query(() => {
      began = true
      return client.query(
        options?.isolation === 'repeatable read'
          ? 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
          : 'BEGIN READ ONLY',
      )
    })
    await query(() => applyExecutionDeadline(client, 'read', budget))
    const result = await query(() => read(client))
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
        // A local disconnect can end the waiter before the server transaction ends.
        if (began && !finished) onUnconfirmedCleanup?.()
      }
    }
  }
}
