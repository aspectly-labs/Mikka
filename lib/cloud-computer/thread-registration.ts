import type { PoolClient, QueryResult } from 'pg'

// A new token is not handed off until its insertion commits; lastUsedAt is null.
export const THREAD_CREDENTIAL_SQL = "INSERT INTO device_tokens (id,\"userId\",name,\"tokenHash\",\"boundDeviceId\",\"boundWorkspaceId\",\"expiresAt\") VALUES ($1,$2,$3,$4,$5,$6,now()+interval '24 hours') RETURNING clock_timestamp() AS now"

export const FINISH_THREAD_REGISTRATION = `UPDATE thread_machines m SET state='running',"lastActiveAt"=now(),"runningSince"=COALESCE(m."runningSince",now()),
"workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"restoreStartedAt"=NULL,"lifecycleAt"=now(),
lifecycle=m.lifecycle||jsonb_build_object('phase',CASE WHEN m.lifecycle->>'phase'='create_requested' THEN 'created' ELSE 'resumed' END,'owner','run-recovery','failures',0)
FROM devices d JOIN device_tokens t ON t."boundDeviceId"=d.id,agent_runs r
WHERE m."runId"=$1 AND m."workerLeaseId"=$2 AND m.state<>'ended'
AND r.id=m."runId" AND r."stopRequestedAt" IS NULL
AND d.id=$3 AND m."deviceId"=d.id AND d."ownerId"=m."ownerId"
AND t."tokenHash"=$4 AND t."revokedAt" IS NULL AND d."lastSeenAt">=$5 AND t."lastUsedAt">=$5
RETURNING m."runId",m."issueId",m."sandboxId",m.epoch,m.lifecycle,m."computeSeconds"`

type ThreadRegistrationMaintenance = {
  status: 'succeeded' | 'failed' | 'stopped' | 'cancelled'
  /** PostgreSQL's own timestamp text, preserving microseconds on this connection. */
  stopRequestedAt: string | null
}

// Maintenance may retain a historical stop only while its original terminal
// status, exact stop marker and native-exit proof still hold. Ordinary task
// completion never receives this exception.
const maintenanceFence = (statusParameter: number, stopParameter: number) =>
  'r.status=$' + statusParameter + ' AND r."stopRequestedAt"::text IS NOT DISTINCT FROM $' + stopParameter +
  ' AND ($' + stopParameter + '::text IS NULL OR r.report#>>\'{safePoint,session}\'=\'exited\')'

const maintenanceFinish = FINISH_THREAD_REGISTRATION.replace('r."stopRequestedAt" IS NULL', maintenanceFence(6, 7))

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
  const maintenanceValues = maintenance ? [maintenance.status, maintenance.stopRequestedAt] : []
  await client.query('BEGIN')
  try {
    const held = await client.query(
      'SELECT 1 FROM agent_runs r JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1 AND ' +
        (maintenance ? maintenanceFence(3, 4) : 'r."stopRequestedAt" IS NULL') +
        ' AND m."workerLeaseId"=$2 AND m.state<>\'ended\' FOR UPDATE OF r,m',
      [runId, leaseId, ...maintenanceValues])
    if (!held.rowCount) {
      await client.query('ROLLBACK')
      return { rowCount: 0, rows: [] }
    }
    const result = await client.query(maintenance ? maintenanceFinish : FINISH_THREAD_REGISTRATION, [runId, leaseId, deviceId, tokenSha256, startedAt, ...maintenanceValues])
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

type PreparationStatement = { text: string; values: (string | null | undefined)[] }

function preparationStatements(p: ThreadRegistrationPreparation): PreparationStatement[] {
  return [
    { text: 'INSERT INTO devices (id,"ownerId",name,kind,"nameLocked") VALUES ($1,$2,$3,\'cloud\',true) ON CONFLICT(id) DO UPDATE SET "removedAt"=NULL', values: [p.deviceId,p.ownerId,'Thread computer'] },
    { text: 'INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch","verifyCommand","remoteUrl") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING', values: [p.repoId,p.deviceId,p.ownerId,p.repoPath,p.baseBranch,p.verifyCommand,p.remoteUrl] },
    { text: 'UPDATE thread_machines SET "deviceId"=$2,"repoId"=$3 WHERE "runId"=$1', values: [p.runId,p.deviceId,p.repoId] },
    { text: 'UPDATE device_tokens SET "revokedAt"=now() WHERE "boundDeviceId"=$1', values: [p.deviceId] },
    { text: THREAD_CREDENTIAL_SQL, values: [p.tokenId,p.ownerId,'Thread worker',p.tokenSha256,p.deviceId,p.workspaceId] },
  ]
}

/**
 * Five parameterized DML statements executed in order inside the caller's
 * transaction while preserving run/machine locks and later fresh rebind.
 */
export async function prepareThreadRegistration(client: Pick<PoolClient, 'query'>, input: ThreadRegistrationPreparation): Promise<{ now: Date }> {
  let last: QueryResult<{ now: Date }> | undefined
  for (const statement of preparationStatements(input)) {
    last = await client.query<{ now: Date }>(statement.text, statement.values)
  }
  const issued = last?.rows[0]
  if (!(issued?.now instanceof Date) || !Number.isFinite(issued.now.getTime())) {
    throw new TypeError('Invalid thread credential preparation clock')
  }
  return issued
}
