import 'server-only'
import { sql } from 'drizzle-orm'
import { db, withDatabaseTransaction } from '@/lib/db'

/** The deletion request waits for already-started managed object writes. A
 * bounded worker can skip a busy account while using the same write guard. */
export async function withAccountWrite<T>(userId: string, work: () => Promise<T>, onBusy?: () => T): Promise<T> {
  return db.transaction(async tx => {
    if (onBusy) {
      const { rows: [lock] } = await tx.execute<{ acquired: boolean }>(sql`SELECT
        pg_try_advisory_xact_lock_shared(hashtextextended(${`mikka-account-write:${userId}`},0)) AS acquired`)
      if (!lock?.acquired) return onBusy()
    }
    await tx.execute(sql`select mikka_account_assert_writable(${userId})`)
    return withDatabaseTransaction(tx, work)
  })
}
