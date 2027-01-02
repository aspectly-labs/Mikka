import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'

const pgDialect = new PgDialect()

// A new token is not handed off until its insertion commits; lastUsedAt is null.
export const THREAD_CREDENTIAL_SQL = "INSERT INTO device_tokens (id,\"userId\",name,\"tokenHash\",\"boundDeviceId\",\"boundWorkspaceId\",\"expiresAt\") VALUES ($1,$2,$3,$4,$5,$6,now()+interval '24 hours') RETURNING clock_timestamp() AS now"

type ThreadRegistrationMaintenance = {
  status: 'succeeded' | 'failed' | 'stopped' | 'cancelled'
  /** PostgreSQL's own timestamp text, preserving microseconds on this connection. */
  stopRequestedAt: string | null
}

// Maintenance may retain a historical stop only while its original terminal
// status, exact stop marker and native-exit proof still hold. Ordinary task
// completion never receives this exception.
const maintenanceFenceSql = (maintenance: ThreadRegistrationMaintenance) =>
  sql`r.status=${maintenance.status} AND r."stopRequestedAt"::text IS NOT DISTINCT FROM ${maintenance.stopRequestedAt} AND (${maintenance.stopRequestedAt}::text IS NULL OR r.report#>>'{safePoint,session}'='exited')`

/**
 * Preserve run -> machine lock order. The UPDATE is a new statement after any
 * lock wait, so it sees committed revocations. It does not take token locks:
 * credential revocation owns its token before stopping the run.
 */
export async function finishThreadRegistration(client: Pick<PoolClient, 'query'>, runId: string,
  leaseId: string, deviceId: string, tokenSha256: string, startedAt: Date, maintenance?: ThreadRegistrationMaintenance) {
  if (maintenance && (!['succeeded','failed','stopped','cancelled'].includes(maintenance.status) ||
    !(maintenance.stopRequestedAt === null || (typeof maintenance.stopRequestedAt === 'string' &&
      maintenance.stopRequestedAt.length > 0 && maintenance.stopRequestedAt.length <= 128)))) throw new Error('Invalid registration maintenance fence')
  const stopFence = maintenance ? maintenanceFenceSql(maintenance) : sql`r."stopRequestedAt" IS NULL`
  await client.query('BEGIN')
  try {
    const heldQuery = pgDialect.sqlToQuery(sql`
      SELECT 1 FROM ${agentRuns} r JOIN thread_machines m ON m."runId"=r.id
      WHERE r.id=${runId} AND ${stopFence} AND m."workerLeaseId"=${leaseId} AND m.state<>'ended' FOR UPDATE OF r,m`)
    const held = await client.query(heldQuery.sql, heldQuery.params)
    if (!held.rowCount) {
      await client.query('ROLLBACK')
      return { rowCount: 0, rows: [] }
    }
    const finishQuery = pgDialect.sqlToQuery(sql`UPDATE thread_machines m SET state='running',"lastActiveAt"=now(),"runningSince"=COALESCE(m."runningSince",now()),
      "workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"restoreStartedAt"=NULL,"lifecycleAt"=now(),
      lifecycle=m.lifecycle||jsonb_build_object('phase',CASE WHEN m.lifecycle->>'phase'='create_requested' THEN 'created' ELSE 'resumed' END,'owner','run-recovery','failures',0)
      FROM devices d JOIN device_tokens t ON t."boundDeviceId"=d.id,${agentRuns} r
      WHERE m."runId"=${runId} AND m."workerLeaseId"=${leaseId} AND m.state<>'ended'
      AND r.id=m."runId" AND ${stopFence}
      AND d.id=${deviceId} AND m."deviceId"=d.id AND d."ownerId"=m."ownerId"
      AND t."tokenHash"=${tokenSha256} AND t."revokedAt" IS NULL AND d."lastSeenAt">=${startedAt} AND t."lastUsedAt">=${startedAt}
      RETURNING m."runId",m."issueId",m."sandboxId",m.epoch,m.lifecycle,m."computeSeconds"`)
    const result = await client.query<{
      runId: string; issueId: string | null; sandboxId: string | null; epoch: number
      lifecycle: { reconcileId?: string; phase: string }; computeSeconds: number
    }>(finishQuery.sql, finishQuery.params)
    if (result.rowCount) await client.query(`UPDATE thread_machines SET lifecycle=lifecycle-'startFailures' WHERE "runId"=$1`, [runId])
    // Invalidate a provider observation begun under the bootstrap lease
    // before releasing the machine lock. Its keepAlive must see a stale ID.
    const observation = result.rows[0]?.lifecycle?.reconcileId
    if (observation) {
      await client.query(`UPDATE thread_machines SET lifecycle=lifecycle-'reconcileId'-'reconcileUntil'
        WHERE "runId"=$1 AND lifecycle->>'reconcileId'=$2`, [runId, observation])
    }
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export type ThreadRegistrationPreparation = {
  runId: string
  deviceId: string
  repoId: string
  ownerId: string
  workspaceId: string
  repoPath: string
  baseBranch: string | null | undefined
  verifyCommand: string | null | undefined
  remoteUrl: string | null | undefined
  tokenId: string
  tokenSha256: string
}

/**
 * Five parameterized DML statements executed in order inside the caller's
 * transaction while preserving run/machine locks and later fresh rebind.
 */
export async function prepareThreadRegistration(client: Pick<PoolClient, 'query'>, p: ThreadRegistrationPreparation): Promise<{ now: Date }> {
  await client.query('INSERT INTO devices (id,"ownerId",name,kind,"nameLocked") VALUES ($1,$2,$3,\'cloud\',true) ON CONFLICT(id) DO UPDATE SET "removedAt"=NULL', [p.deviceId, p.ownerId, 'Thread computer'])
  await client.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch","verifyCommand","remoteUrl") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING', [p.repoId, p.deviceId, p.ownerId, p.repoPath, p.baseBranch, p.verifyCommand, p.remoteUrl])
  await client.query('UPDATE thread_machines SET "deviceId"=$2,"repoId"=$3 WHERE "runId"=$1', [p.runId, p.deviceId, p.repoId])
  await client.query('UPDATE device_tokens SET "revokedAt"=now() WHERE "boundDeviceId"=$1', [p.deviceId])
  const last = await client.query<{ now: Date }>(THREAD_CREDENTIAL_SQL, [p.tokenId, p.ownerId, 'Thread worker', p.tokenSha256, p.deviceId, p.workspaceId])
  const issued = last?.rows[0]
  if (!(issued?.now instanceof Date) || !Number.isFinite(issued.now.getTime())) {
    throw new TypeError('Invalid thread credential preparation clock')
  }
  return issued
}
