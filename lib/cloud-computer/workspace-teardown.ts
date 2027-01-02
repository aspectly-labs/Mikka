import 'server-only'
import { withPoolTransaction } from '../db/pool-transaction'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { threadMachineProvider } from './thread-machines'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { attemptSandboxKill, type KillSandbox, type PendingSandboxKill as Pending } from './sandbox-kill-custody'
export type { KillSandbox } from './sandbox-kill-custody'

const pgDialect = new PgDialect()

/**
 * Kills a sandbox of a deleted workspace on the key that created it, its owner's
 * (orchestration § 2), including a personal key Cloud no longer uses for anything
 * else (e2bTeardownAccount). Resolves to that key's name. Tests replace
 * threadMachineProvider.kill.
 */
export const teardownKill: KillSandbox = (ownerId, sandboxId) => threadMachineProvider.kill(sandboxId, ownerId, { teardown: true })

/**
 * 删除工作区, and account deletion for the workspaces only that person belongs
 * to: every Bot computer (cloud_machines) and thread machine of the workspace,
 * whoever owns it, is fenced and its sandbox killed before the rows go. In one
 * transaction the runs on those machines stop, their worker credentials are
 * revoked, their devices are removed and a retry row is written per sandbox;
 * then each sandbox is killed on its owner's key. A failed kill never stops the
 * deletion: its row stays and the run-recovery cron retries it
 * (retrySandboxKills). `exceptOwner` skips machines an earlier step already
 * cleaned up for that person (lib/account/runtime-cleanup.ts).
 */
export async function teardownWorkspaceMachines(database: Pool, workspaceId: string, options: { exceptOwner?: string; kill?: KillSandbox } = {}) {
  const except = options.exceptOwner ?? null
  const pending = await withPoolTransaction(database, async client => {
    const threads = (await client.query<{ runId: string; ownerId: string; sandboxId: string | null; deviceId: string | null }>(
      'SELECT "runId","ownerId","sandboxId","deviceId" FROM thread_machines WHERE "workspaceId"=$1 AND ($2::text IS NULL OR "ownerId"<>$2) FOR UPDATE', [workspaceId, except])).rows
    const computers = (await client.query<{ ownerId: string; sandboxId: string | null; deviceId: string | null }>(
      'SELECT "ownerId","sandboxId","deviceId" FROM cloud_machines WHERE "workspaceId"=$1 AND ($2::text IS NULL OR "ownerId"<>$2) FOR UPDATE', [workspaceId, except])).rows
    const machines = [...threads, ...computers]
    const devices = [...new Set(machines.flatMap(row => row.deviceId ? [row.deviceId] : []))]
    const stopRuns = pgDialect.sqlToQuery(sql`UPDATE ${agentRuns} SET status='stopped',"stopRequestedAt"=COALESCE("stopRequestedAt",now()),"finishedAt"=COALESCE("finishedAt",now()),"updatedAt"=now()
      WHERE (id=ANY(${sql.param(threads.map(row => row.runId))}::uuid[]) OR "deviceId"=ANY(${sql.param(devices)}::uuid[])) AND status=ANY(${sql.param([...UNFINISHED_RUN_STATUSES])}::text[])`)
    await client.query(stopRuns.sql, stopRuns.params)
    // device_tokens are keyed by boundWorkspaceId, not "workspaceId": deleting the workspace's rows would leave them valid.
    await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=ANY($1::uuid[])', [devices])
    await client.query('UPDATE devices SET "removedAt"=COALESCE("removedAt",now()) WHERE id=ANY($1::uuid[]) AND kind=\'cloud\'', [devices])
    const pending = machines.flatMap(row => row.sandboxId ? [{ sandboxId: row.sandboxId, ownerId: row.ownerId }] : [])
    if (pending.length) await client.query(`INSERT INTO sandbox_kill_retries ("sandboxId","ownerId") SELECT * FROM unnest($1::text[],$2::text[]) ON CONFLICT ("sandboxId") DO NOTHING`,
      [pending.map(row => row.sandboxId), pending.map(row => row.ownerId)])
    if (pending.length) armDueTimerAfterCommit(client, 'run-recovery')
    return pending
  })
  const results = await Promise.all(pending.map(row => attemptSandboxKill(database, options.kill ?? teardownKill, row)))
  const killed = results.filter(result => result.completed).length
  return { killed, pending: pending.length - killed }
}

/**
 * The run-recovery cron's retry of kills a deletion could not finish, each when
 * its wait is over (NEXT_ATTEMPT_SQL); with `ownerId`, all of that person's at
 * once (account deletion retries them while their key still exists). Returns
 * how many are still pending.
 */
export async function retrySandboxKills(database: Pool, options: { ownerId?: string; kill?: KillSandbox; limit?: number } = {}) {
  const rows = (await database.query<Pending>(`SELECT "sandboxId","ownerId",attempts FROM sandbox_kill_retries
    WHERE ($1::text IS NOT NULL AND "ownerId"=$1) OR ($1::text IS NULL AND ("nextAttemptAt" IS NULL OR "nextAttemptAt"<=now()))
    ORDER BY "lastAttemptAt" NULLS FIRST,"createdAt" LIMIT $2`, [options.ownerId ?? null, options.limit ?? 50])).rows
  let killed = 0
  for (const row of rows) if ((await attemptSandboxKill(database, options.kill ?? teardownKill, row)).completed) killed++
  return { killed, pending: rows.length - killed }
}
