import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import { agentRuns } from '../../lib/db/schema'
import { withPoolTransaction } from '../../lib/db/pool-transaction'

export async function checkProfileUnderRunLock(db: Pool | PoolClient, runId: string) {
  const { assertLockedRunProfileClaim } = await import('../../lib/factory/profile-admission')
  async function check(client: PoolClient) {
    const [run] = await drizzle(client).select().from(agentRuns).where(eq(agentRuns.id, runId)).for('update')
    assert.ok(run)
    await assertLockedRunProfileClaim(client, run)
  }
  return 'release' in db ? check(db) : withPoolTransaction(db, check)
}
