import 'server-only'
import { sql } from 'drizzle-orm'
import { bindE2BResource, e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { isExternalE2BResource, killExternalSandbox } from './e2b-external-custody'
import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { observePoolCommits } from '@/lib/db/commit-effects'
import { agentRuns } from '@/lib/db/schema'
import { machineChanged } from '@/lib/live/computer-state'
import { querySql } from '@/lib/primitives/pg-sql'
import { cleanupErrorIdentifier, type AccountCleanupOptions } from './cleanup-result'

export interface AccountCloudProvider {
  kill(workspaceId: string, sandboxId: string): Promise<void>
  snapshots(workspaceId: string, sandboxId: string): Promise<string[]>
  deleteSnapshot(workspaceId: string, snapshotId: string): Promise<void>
  endRuns(userId: string, runIds: string[]): Promise<void>
}
/** Retire resources managed by this installation during owner deletion. */
const ownerProvider = (ownerId: string): AccountCloudProvider => ({
  async kill(_workspaceId, sandboxId) {
    if (await isExternalE2BResource(ownerId, 'sandbox', sandboxId)) { await killExternalSandbox(ownerId, sandboxId, { logFailure: true }); return }
    const { Sandbox } = await import('e2b')
    await Sandbox.kill(sandboxId, { apiKey: (await e2bResourceAccount(ownerId, 'sandbox', sandboxId)).apiKey, requestTimeoutMs: 20_000 })
  },
  async snapshots(_workspaceId, sandboxId) {
    if (await isExternalE2BResource(ownerId, 'sandbox', sandboxId)) return []
    const { Sandbox } = await import('e2b')
    const account = await e2bResourceAccount(ownerId, 'sandbox', sandboxId)
    const options = { apiKey: account.apiKey, requestTimeoutMs: 20_000 }
    const pages = Sandbox.listSnapshots({ ...options, sandboxId }), ids: string[] = []
    while (pages.hasNext) ids.push(...(await pages.nextItems(options)).map(row => row.snapshotId))
    for (const id of ids) await bindE2BResource(ownerId, 'snapshot', id, account.scope)
    return ids
  },
  async deleteSnapshot(_workspaceId, snapshotId) {
    if (await isExternalE2BResource(ownerId, 'snapshot', snapshotId)) return
    const { Sandbox } = await import('e2b')
    await Sandbox.deleteSnapshot(snapshotId, { apiKey: (await e2bResourceAccount(ownerId, 'snapshot', snapshotId)).apiKey, requestTimeoutMs: 20_000 })
  },
  async endRuns(userId, runIds) {
    if (!runIds.length) return
    const { afterRunEnded } = await import('@/lib/run-completion-effects')
    for (const runId of runIds) await afterRunEnded(userId, runId)
    const { screenCaptures } = await import('@/lib/captures/screen')
    await screenCaptures.stopRunRecordings(runIds)
  },
})

/** Main Bot computers are keyed by workspace AND owner (20261029080001), never workspace alone. */
export async function cleanupOwnedCloudMachines(ownerId: string, database: Pool, runtime = ownerProvider(ownerId), { job, blockerErrors = {} }: AccountCleanupOptions = {}): Promise<string[]> {
  if (!job) return drain(ownerId, database, runtime, blockerErrors)
  const grant = randomUUID(), key = 'mikka-account-cloud-cleanup:' + job.id + ':' + grant
  await job.client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key])
  try { return await drain(ownerId, database, runtime, blockerErrors, grant) }
  finally { await job.client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]) }
}

async function drain(ownerId: string, database: Pool, runtime: AccountCloudProvider, blockerErrors: Record<string, string>, grant?: string): Promise<string[]> {
  observePoolCommits(database)
  const reasons = new Set<string>()
  const machines = (await database.query<{ workspaceId: string }>('SELECT "workspaceId" FROM cloud_machines WHERE "ownerId"=$1 ORDER BY "workspaceId"', [ownerId])).rows
  for (const machine of machines) {
    const client = await database.connect()
    let sandboxId: string | null = null, runs: string[] = [], pending = false
    try {
      await client.query('BEGIN')
      // Only the backend holding this deletion job can authorize its guarded cleanup.
      if (grant) await client.query("SELECT set_config('mikka.account_cloud_cleanup_grant',$1,true)", [grant])
      const row = (await client.query('SELECT * FROM cloud_machines WHERE "workspaceId"=$1 AND "ownerId"=$2 FOR UPDATE', [machine.workspaceId, ownerId])).rows[0]
      if (!row) { await client.query('COMMIT'); continue }
      // An expired lease is not proof an external allocation did not happen.
      pending = Boolean(row.provisionLeaseId || row.provisionLeaseUntil) &&
        !(grant && row.operationId && await isExternalE2BResource(ownerId, 'operation', row.operationId, client))
      if (!pending) {
        sandboxId = row.sandboxId
        runs = (await querySql<{ id: string }>(client, sql`UPDATE ${agentRuns} r SET status='stopped',"stopRequestedAt"=COALESCE(r."stopRequestedAt",now()),"finishedAt"=COALESCE(r."finishedAt",now())
          WHERE r."userId"=${ownerId} AND r.status=ANY(${sql.param(['queued','preparing','running','paused','waiting_input','finishing'])}::text[]) AND (
            (r."deviceId"=${row.deviceId} AND ${row.deviceId}::uuid IS NOT NULL) OR EXISTS(SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=${ownerId} AND b."workspaceId"=${machine.workspaceId} AND NOT EXISTS(SELECT 1 FROM thread_machines t WHERE t."runId"=r.id))) RETURNING r.id`)).rows.map(item => item.id)
        if (row.deviceId) await client.query('UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "userId"=$1 AND "boundDeviceId"=$2', [ownerId, row.deviceId])
        await client.query('UPDATE cloud_machines SET state=\'error\',"runtimeReady"=false,"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "workspaceId"=$1 AND "ownerId"=$2', [machine.workspaceId, ownerId])
      }
      if (!pending) await machineChanged(client, database, ownerId, machine.workspaceId)
      await client.query('COMMIT')
    } catch (error) { blockerErrors.cloud_runtime_cleanup_required = cleanupErrorIdentifier(error); await client.query('ROLLBACK'); reasons.add('cloud_runtime_cleanup_required'); continue }
    finally { client.release() }
    if (pending) { reasons.add('cloud_provision_cleanup_pending'); continue }
    try { await runtime.endRuns(ownerId, runs); if (sandboxId) await runtime.kill(machine.workspaceId, sandboxId) }
    catch (error) { blockerErrors.cloud_runtime_cleanup_required = cleanupErrorIdentifier(error); reasons.add('cloud_runtime_cleanup_required') }
  }
  // Keep source references until every provider deletion acknowledges. Repeated
  // DELETE of a known owned object is idempotent; no mapping disappears first.
  const sources = (await database.query<{ workspaceId: string; sandboxId: string }>(`SELECT "workspaceId","sandboxId" FROM cloud_machines WHERE "ownerId"=$1 AND "sandboxId" IS NOT NULL
    UNION SELECT "workspaceId","sandboxId" FROM thread_machines WHERE "ownerId"=$1 AND "sandboxId" IS NOT NULL`, [ownerId])).rows
  // `thread_machines."snapshotId"` is the template/image a machine was created
  // from, not a provider snapshot. Deleting it would target shared template
  // IDs such as 'claude' or 'codex'. Only owner-created filesystem snapshots
  // of this task machine are deleted here.
  const snapshots = (await database.query<{ workspaceId: string; snapshotId: string }>(`SELECT "workspaceId","snapshotId" FROM workspace_snapshots WHERE "ownerId"=$1
    UNION SELECT "workspaceId","filesystemSnapshotId" FROM thread_machines WHERE "ownerId"=$1 AND "filesystemSnapshotId" IS NOT NULL`, [ownerId])).rows
  const owned = new Map(snapshots.map(row => [`${row.workspaceId}:${row.snapshotId}`, row]))
  for (const source of sources) {
    try { for (const snapshotId of await runtime.snapshots(source.workspaceId, source.sandboxId)) owned.set(`${source.workspaceId}:${snapshotId}`, { workspaceId: source.workspaceId, snapshotId }) }
    catch (error) { blockerErrors.cloud_snapshot_inventory_pending = cleanupErrorIdentifier(error); reasons.add('cloud_snapshot_inventory_pending') }
  }
  for (const snapshot of owned.values()) {
    try { await runtime.deleteSnapshot(snapshot.workspaceId, snapshot.snapshotId) }
    catch (error) { blockerErrors.cloud_snapshot_cleanup_required = cleanupErrorIdentifier(error); reasons.add('cloud_snapshot_cleanup_required') }
  }
  return [...reasons]
}
