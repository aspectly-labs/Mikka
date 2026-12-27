import assert from 'node:assert/strict'
import type { Pool, PoolClient } from 'pg'
import { withPoolTransaction } from '../../lib/db/pool-transaction'

export async function checkProfileUnderRunLock(db: Pool | PoolClient, runId: string) {
  const { assertLockedRunProfileClaim } = await import('../../lib/factory/profile-admission')
  async function check(client: PoolClient) {
    const { rows: [run] } = await client.query<Parameters<typeof assertLockedRunProfileClaim>[1]>(
      'SELECT * FROM agent_runs WHERE id=$1 FOR UPDATE', [runId])
    assert.ok(run)
    await assertLockedRunProfileClaim(client, run)
  }
  return 'release' in db ? check(db) : withPoolTransaction(db, check)
}
