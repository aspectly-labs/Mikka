import { sql } from 'drizzle-orm'
import { agentRuns } from '../../lib/db/schema'
import { pgStatement } from '../../lib/tenant-data/pg-statement'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { runPolicySchema } from '@mikka/protocol/agent-policy'
import { createFactoryClaim } from '../../lib/factory/claim'
import { factoryCheckAssignment } from '../../lib/factory/checks'
import { FactoryError } from '../../lib/factory/contract'
import type { createFactoryStore } from '../../lib/factory/store'

/** Drive the real check guard for schema-local review fixtures. */
export function claimFixtureFactoryCheck(pool: Pool, store: ReturnType<typeof createFactoryStore>) {
  const guard = createFactoryClaim(store, (tx, task, runId) => factoryCheckAssignment(tx, task.userId, runId))

  return async (userId: string, deviceId: string, runId: string, leaseExpiresAt: string, onClaim?: (tx: PoolClient) => Promise<void>) => {
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const assignment = await guard(tx, userId, deviceId, runId)
      await onClaim?.(tx)
      const policy = runPolicySchema.parse(assignment.policy)
      const baseBranch = z.string().parse(assignment.baseBranch)
      const updated = await tx.query(
        ...pgStatement(sql`UPDATE ${agentRuns} SET status='preparing', "startedAt"=now(), "leaseExpiresAt"=${leaseExpiresAt}, "updatedAt"=now()
          WHERE id=${runId} AND "userId"=${userId} AND "deviceId"=${deviceId} AND status='queued' AND "stopRequestedAt" IS NULL`),
      )
      if (updated.rowCount !== 1) throw new FactoryError('factoryRunMismatch')
      await tx.query('COMMIT')
      return { ...assignment, policy, baseBranch }
    } catch (error) {
      await tx.query('ROLLBACK')
      throw error
    } finally {
      tx.release()
    }
  }
}
