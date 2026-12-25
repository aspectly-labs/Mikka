import type { PoolClient, QueryResult } from 'pg'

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

type ThreadRegistrationMaintenance = { status: 'succeeded' | 'failed' | 'stopped' | 'cancelled'; stopRequestedAt: string | null }

const maintenanceFence = (statusParameter: number, stopParameter: number) =>
  'r.status=$' + statusParameter + ' AND r."stopRequestedAt"::text IS NOT DISTINCT FROM $' + stopParameter +
  ' AND ($' + stopParameter + '::text IS NULL OR r.report#>>\'{safePoint,session}\'=\'exited\')'

const maintenanceFinish = FINISH_THREAD_REGISTRATION.replace('r."stopRequestedAt" IS NULL', maintenanceFence(6, 7))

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
    if (!held.rowCount) { await client.query('ROLLBACK'); return { rowCount: 0, rows: [] } }
    const result = await client.query(maintenance ? maintenanceFinish : FINISH_THREAD_REGISTRATION, [runId, leaseId, deviceId, tokenSha256, startedAt, ...maintenanceValues])
    await client.query('COMMIT')
    return result
  } catch (error) { await client.query('ROLLBACK'); throw error }
}

export type ThreadRegistrationPreparation = {
  runId: string; deviceId: string; repoId: string; ownerId: string; workspaceId: string; repoPath: string
  baseBranch: string | null | undefined; verifyCommand: string | null | undefined; remoteUrl: string | null | undefined
  tokenId: string; tokenSha256: string
}

export async function prepareThreadRegistration(client: Pick<PoolClient, 'query'>, p: ThreadRegistrationPreparation): Promise<{ now: Date }> {
  const statements: [string, (string | null | undefined)[]][] = [
    ['INSERT INTO devices (id,"ownerId",name,kind,"nameLocked") VALUES ($1,$2,$3,\'cloud\',true) ON CONFLICT(id) DO UPDATE SET "removedAt"=NULL', [p.deviceId, p.ownerId, 'Thread computer']],
    ['INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch","verifyCommand","remoteUrl") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING', [p.repoId, p.deviceId, p.ownerId, p.repoPath, p.baseBranch, p.verifyCommand, p.remoteUrl]],
    ['UPDATE thread_machines SET "deviceId"=$2,"repoId"=$3 WHERE "runId"=$1', [p.runId, p.deviceId, p.repoId]],
    ['UPDATE device_tokens SET "revokedAt"=now() WHERE "boundDeviceId"=$1', [p.deviceId]],
    [THREAD_CREDENTIAL_SQL, [p.tokenId, p.ownerId, 'Thread worker', p.tokenSha256, p.deviceId, p.workspaceId]],
  ]
  let last: QueryResult<{ now: Date }> | undefined
  for (const [text, values] of statements) last = await client.query<{ now: Date }>(text, values)
  const issued = last?.rows[0]
  if (!(issued?.now instanceof Date) || !Number.isFinite(issued.now.getTime())) throw new TypeError('Invalid thread credential preparation clock')
  return issued
}
