import 'server-only'
import { sql } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { holdsReconcilePerson } from './reconcile-people'

/** Only the scheduled owner supplies this. Webhook and initial-connection deliveries keep their normal contracts. */
export interface ScheduledWorkFence {
  check(owner?: string): Promise<void>
  lock(tx: Pick<typeof db, 'execute'>, owner?: string): Promise<void>
}
export class ReconcileNoLongerOwned extends Error {}
export function reconcileFence(userId: string, token: string, deadline = Infinity): ScheduledWorkFence {
  const budget = (owner?: string) => {
    if ((owner !== undefined && owner !== userId) || Date.now() >= deadline) throw new ReconcileNoLongerOwned()
  }
  return {
    async check(owner) {
      budget(owner)
      if (!await holdsReconcilePerson(pool, userId, token)) throw new ReconcileNoLongerOwned()
      budget()
    },
    async lock(tx, owner) {
      budget(owner)
      // Hold the owner row until this short local commit ends. Never hold it during provider I/O.
      const claim = await tx.execute(sql`SELECT 1 FROM suggestion_trigger_checks
        WHERE "userId"=${userId} AND "reconcileLeaseToken"=${token} AND "reconcileAfter">clock_timestamp() FOR SHARE`)
      if (!claim.rowCount) throw new ReconcileNoLongerOwned()
      budget()
    },
  }
}
