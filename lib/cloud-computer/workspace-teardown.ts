import 'server-only'
import type { Pool } from 'pg'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { cleanupErrorIdentifier } from '@/lib/account/cleanup-result'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { sandboxGone, threadMachineProvider } from './thread-machines'

type KillSandbox = (ownerId: string, sandboxId: string) => Promise<string | void>
export const teardownKill: KillSandbox = (ownerId, sandboxId) => threadMachineProvider.kill(sandboxId, ownerId, { teardown: true })

interface Pending { sandboxId: string; ownerId: string; attempts?: number }
const NEXT_ATTEMPT_SQL = `now() + least(interval '1 minute' * power(2, least(attempts, 20)), interval '6 hours')`

async function attempt(database: Pick<Pool, 'query'>, kill: KillSandbox, row: Pending) {
  let keyId: string | void = undefined
  try { keyId = await kill(row.ownerId, row.sandboxId) }
  catch (error) {
    if (!sandboxGone(error)) {
      const reason = cleanupErrorIdentifier(error)
      const updated = await database.query<{ attempts: number }>(`UPDATE sandbox_kill_retries SET "nextAttemptAt"=${NEXT_ATTEMPT_SQL},attempts=attempts+1,
        "lastAttemptAt"=now(),"lastError"=$2 WHERE "sandboxId"=$1 RETURNING attempts`, [row.sandboxId, reason])
      logCodedError(new CodedError('sandbox_kill_failed', { cause: error }),
        { sandboxId: row.sandboxId, ownerId: row.ownerId, attempts: updated.rows[0]?.attempts ?? 0, reason })
      return false
    }
  }
  await database.query('DELETE FROM sandbox_kill_retries WHERE "sandboxId"=$1 AND "ownerId"=$2', [row.sandboxId, row.ownerId])
  console.info(JSON.stringify({ event: 'sandbox_killed', sandboxId: row.sandboxId, ownerId: row.ownerId, ...(keyId ? { keyId } : {}) }))
  return true
}

export async function teardownWorkspaceMachines(database: Pool, workspaceId: string, options: { exceptOwner?: string; kill?: KillSandbox } = {}) {
  const except = options.exceptOwner ?? null, client = await database.connect()
  let pending: Pending[]
  try {
    await client.query('BEGIN')
    const threads = (await client.query<{ runId: string; ownerId: string; sandboxId: string | null; deviceId: string | null }>(
      'SELECT "runId","ownerId","sandboxId","deviceId" FROM thread_machines WHERE "workspaceId"=$1 AND ($2::text IS NULL OR "ownerId"<>$2) FOR UPDATE', [workspaceId, except])).rows
    const computers = (await client.query<{ ownerId: string; sandboxId: string | null; deviceId: string | null }>(
      'SELECT "ownerId","sandboxId","deviceId" FROM cloud_machines WHERE "workspaceId"=$1 AND ($2::text IS NULL OR "ownerId"<>$2) FOR UPDATE', [workspaceId, except])).rows
    const machines = [...threads, ...computers]
    const devices = [...new Set(machines.flatMap(row => row.deviceId ? [row.deviceId] : []))]
    await client.query(`UPDATE agent_runs SET status='stopped',"stopRequestedAt"=COALESCE("stopRequestedAt",now()),"finishedAt"=COALESCE("finishedAt",now()),"updatedAt"=now()
      WHERE (id=ANY($1::uuid[]) OR "deviceId"=ANY($2::uuid[])) AND status=ANY($3::text[])`, [threads.map(row => row.runId), devices, [...UNFINISHED_RUN_STATUSES]])
    await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=ANY($1::uuid[])', [devices])
    await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=ANY($1::uuid[]) AND kind=\'cloud\'', [devices])
    pending = machines.flatMap(row => row.sandboxId ? [{ sandboxId: row.sandboxId, ownerId: row.ownerId }] : [])
    if (pending.length) {
      await client.query(`INSERT INTO sandbox_kill_retries ("sandboxId","ownerId") SELECT * FROM unnest($1::text[],$2::text[]) ON CONFLICT ("sandboxId") DO NOTHING`,
        [pending.map(row => row.sandboxId), pending.map(row => row.ownerId)])
      armDueTimerAfterCommit(client, 'run-recovery')
    }
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  const killed = await Promise.all(pending.map(row => attempt(database, options.kill ?? teardownKill, row)))
  return { killed: killed.filter(Boolean).length, pending: killed.filter(done => !done).length }
}

export async function retrySandboxKills(database: Pool, options: { ownerId?: string; kill?: KillSandbox; limit?: number } = {}) {
  const rows = (await database.query<Pending>(`SELECT "sandboxId","ownerId",attempts FROM sandbox_kill_retries
    WHERE ($1::text IS NOT NULL AND "ownerId"=$1) OR ($1::text IS NULL AND ("nextAttemptAt" IS NULL OR "nextAttemptAt"<=now()))
    ORDER BY "lastAttemptAt" NULLS FIRST,"createdAt" LIMIT $2`, [options.ownerId ?? null, options.limit ?? 50])).rows
  let killed = 0
  for (const row of rows) if (await attempt(database, options.kill ?? teardownKill, row)) killed++
  return { killed, pending: rows.length - killed }
}
