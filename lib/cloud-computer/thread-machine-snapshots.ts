import 'server-only'
import { isCloudEdition } from '@/lib/edition'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, threads } from '@/lib/db/schema'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { taskActivityChanged } from '../factory/activity-live'
import { ComputerError } from '@/lib/computer/store'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { credentialScrubCommand } from '@mikka/protocol/credential-globs'
import { e2bSnapshotFallbackSafe } from './e2b-compute-billing'
import { threadLifecycleProvider, threadSnapshotName, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import type { Actor } from './subagents'
import { isE2bSnapshotUnusable, type ThreadMachineRecord } from './machine-types'
import {
  COMPUTE_SECONDS_SQL,
  isUnclaimedQueuedRun,
  THREAD_MACHINE_SQL,
  threadMachineArchiveProvider,
  type threadMachineProvider,
} from './thread-machines'

export type ThreadSnapshotRow = {
  sandboxId: string; epoch: number; issueId: string | null
  snapshotState: string; snapshotOperationId: string | null; filesystemSnapshotId: string | null
}

async function tryDeleteSnapshot(ownerId: string, snapshotId: string): Promise<boolean> {
  try {
    await threadLifecycleProvider.deleteSnapshot(snapshotId, ownerId)
    return true
  } catch {
    // boundary-fallback: E2B deleteSnapshot failure keeps DB reference so account cleanup can retry snapshot deletion
    return false
  }
}

async function deleteAndClearSnapshot(query: Pick<PoolClient, 'query'>, ownerId: string, runId: string, snapshotId: string, resetState = false) {
  if (!await tryDeleteSnapshot(ownerId, snapshotId)) return
  await query.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL${resetState ? `,"snapshotState"='none'` : ''}
    WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [runId, snapshotId])
}

/**
 * Forgets a thread's lost sandbox so a new one is created for the same thread
 * (orchestration.md § 4): a new operation ID, the running interval closed.
 * With a lease, only that lease's row is reset.
 */
export async function replaceGoneSandbox(query: Pick<Pool, 'query'>, runId: string, template: string, leaseId?: string) {
  const replaced = (await query.query<ThreadMachineRecord>(`UPDATE thread_machines SET "sandboxId"=NULL,"operationId"=$2,"snapshotId"=$4,"templateKind"=$5,state='starting',"restoreStartedAt"=NULL,
      "environmentSnapshotId"=NULL,
      lifecycle=(lifecycle-'creationProof'-'creationMissingAt')||CASE WHEN $6::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END,
      ${COMPUTE_SECONDS_SQL}
    WHERE "runId"=$1 AND state<>'ended' AND ($3::uuid IS NULL OR "workerLeaseId"=$3) RETURNING *`, [runId, randomUUID(), leaseId ?? null, template, cloudTemplateOrigin(template)?.kind ?? null, isCloudEdition()])).rows[0]
  if (replaced) taskActivityChanged(query, runId)
  return replaced
}

async function snapshotHasOtherReader(query: Pick<PoolClient, 'query'>, actor: Actor, runId: string, snapshotId: string) {
  return Boolean((await query.query(`SELECT 1 FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "filesystemSnapshotId"=$3 AND "runId"<>$4 LIMIT 1`,
    [actor.userId, actor.workspaceId, snapshotId, runId])).rowCount)
}

/** Only the same proved Work Thread (or two truly unbound runs of the same
 * legacy Task) can replace an older snapshot. Lock each old machine before
 * releasing its reference; handoff also locks the source machine. */
async function releaseSupersededThreadSnapshots(client: PoolClient, actor: Actor, runId: string, keepSnapshotId: string) {
  const { rows } = await drizzle(client).execute<{ runId: string; filesystemSnapshotId: string }>(sql`
    WITH source AS (
      SELECT r.thread_id,m."issueId" FROM thread_machines m
      JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."issueId" IS NOT DISTINCT FROM m."issueId"
      WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId" IS NOT NULL
        AND ((r.thread_id IS NULL AND (r."workspaceId" IS NULL OR r."workspaceId"=m."workspaceId"))
          OR EXISTS (SELECT 1 FROM ${threads} t WHERE t.id=r.thread_id AND t.owner_id=m."ownerId" AND t.kind='work'
            AND t.workspace_id=m."workspaceId" AND r."workspaceId"=t.workspace_id AND t.issue_id IS NOT DISTINCT FROM m."issueId"))
    )
    SELECT m."runId",m."filesystemSnapshotId" FROM source s JOIN thread_machines m
      ON m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."issueId" IS NOT DISTINCT FROM s."issueId"
    JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId"
      AND r."issueId" IS NOT DISTINCT FROM m."issueId" AND r.thread_id IS NOT DISTINCT FROM s.thread_id
    WHERE m."runId"<>${runId} AND m."filesystemSnapshotId"<>${keepSnapshotId}
      AND (r."workspaceId"=m."workspaceId" OR (s.thread_id IS NULL AND r."workspaceId" IS NULL))
    FOR UPDATE OF m SKIP LOCKED`)
  for (const row of rows) {
    if (!await snapshotHasOtherReader(client, actor, row.runId, row.filesystemSnapshotId) &&
        !await tryDeleteSnapshot(actor.userId, row.filesystemSnapshotId)) continue
    await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
      WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [row.runId, row.filesystemSnapshotId])
  }
}

/** The create ACK and exact-name reconciliation share the same fenced writer. */
async function adoptThreadSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow,
  snapshotId: string, retireReplacedImage = false) {
  const updated = await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=$3,"snapshotTakenAt"=now(),"snapshotState"='ready'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState"=$5 AND "snapshotOperationId" IS NOT DISTINCT FROM $6::uuid AND state<>'ended'
    RETURNING "runId"`, [runId, machine.epoch, snapshotId, machine.sandboxId, machine.snapshotState, machine.snapshotOperationId])
  if (!updated.rowCount) return false
  const stale = machine.filesystemSnapshotId
  if (retireReplacedImage && stale && stale !== snapshotId && !await snapshotHasOtherReader(client, actor, runId, stale))
    await tryDeleteSnapshot(actor.userId, stale)
  await releaseSupersededThreadSnapshots(client, actor, runId, snapshotId)
  return true
}

async function markThreadSnapshotFailed(client: Pick<PoolClient, 'query'>, runId: string, machine: ThreadSnapshotRow) {
  await client.query(`UPDATE thread_machines SET "snapshotState"='failed'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND "snapshotState"=$4 AND "snapshotOperationId" IS NOT DISTINCT FROM $5::uuid AND state<>'ended'`,
  [runId, machine.epoch, machine.sandboxId, machine.snapshotState, machine.snapshotOperationId])
}

async function reconcileSnapshotByName(
  client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow, failIfMissing: boolean,
): Promise<'adopted' | 'failed' | 'missing' | 'unavailable'> {
  let found
  try { found = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)) }
  catch {
    // boundary-fallback: E2B listSnapshots failure leaves creating state for later reconciliation instead of taking a duplicate snapshot
    return 'unavailable'
  }
  if (found.length === 1) return (await adoptThreadSnapshot(client, actor, runId, machine, found[0].snapshotId)) ? 'adopted' : 'missing'
  if (failIfMissing || found.length > 1) { await markThreadSnapshotFailed(client, runId, machine); return 'failed' }
  return 'missing'
}

/** A snapshot whose create response was lost may exist under this run's exact
 * name. One match is adopted, zero or several are a recorded failure; a failed
 * listing leaves `creating` so a later pass reconciles instead of taking a
 * second snapshot. DB state, never provider metadata, remains the source. */
export async function reconcileCreatingSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  const outcome = await reconcileSnapshotByName(client, actor, runId, machine, true)
  return outcome === 'adopted' || outcome === 'failed'
}

/** Retirement is the end of the task's VM and its snapshots. A snapshot still
 * referenced by another row of the same task is kept for that row; otherwise
 * an acknowledged delete clears this row. A failed delete keeps the reference
 * so account cleanup can retry it. */
export async function releaseEndedThreadSnapshot(pool: Pool, actor: Actor, runId: string, snapshotId: string) {
  if (!await snapshotHasOtherReader(pool, actor, runId, snapshotId) && !await tryDeleteSnapshot(actor.userId, snapshotId)) return
  await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "filesystemSnapshotId"=$4`,
  [runId, actor.userId, actor.workspaceId, snapshotId])
}

/** Snapshot the task's filesystem only after its native process exited and the
 * credential paths are removed. A failure never fails the pause: the next run
 * takes a new snapshot. `creating` is persisted before provider I/O so a lost
 * ACK is reconciled, not repeated. */
export async function takeThreadSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  if (machine.snapshotState === 'creating') { await reconcileSnapshotByName(client, actor, runId, machine, true); return }
  if (machine.snapshotState !== 'none' && machine.snapshotState !== 'failed') return
  // A park transaction can roll back after the provider created the image
  // (a pause failure). The exact per-run name recovers that image instead of
  // taking a second one. A failed listing proceeds; storage cannot block pause.
  if (machine.snapshotState === 'none') {
    const existing = await reconcileSnapshotByName(client, actor, runId, machine, false)
    if (existing === 'adopted' || existing === 'failed') return
  }
  try {
    // Connecting would resume a provider-paused VM. Leave the snapshot to the
    // next run, which resumes it and parks again.
    const observed = await threadLifecycleProvider.info(machine.sandboxId, actor.userId)
    if (observed.state !== 'running') return
    const sandbox = await threadMachineArchiveProvider.connectRunning(actor.userId, machine.sandboxId, client)
    const scrubbed = await sandbox.commands.run(credentialScrubCommand(), { user: 'root', timeoutMs: 20_000 })
    if (scrubbed.exitCode !== 0) throw new Error('Thread credential scrub failed')
  } catch {
    // Never snapshot a filesystem that may still hold a credential.
    await markThreadSnapshotFailed(client, runId, machine)
    return
  }
  const operationId = randomUUID()
  const intent = await client.query(`UPDATE thread_machines SET "snapshotOperationId"=$3,"snapshotState"='creating'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState" IN ('none','failed') AND state<>'ended' RETURNING "runId"`,
  [runId, machine.epoch, operationId, machine.sandboxId])
  if (!intent.rowCount) return
  const current = { ...machine, snapshotState: 'creating', snapshotOperationId: operationId }
  try {
    const created = await threadLifecycleProvider.createSnapshot(machine.sandboxId, actor.userId, threadSnapshotName(runId))
    await adoptThreadSnapshot(client, actor, runId, current, created.snapshotId, true)
  } catch {
    await reconcileSnapshotByName(client, actor, runId, current, true)
  }
}

/** Record an unusable snapshot and delete it best-effort, then let the caller
 * rebuild from the official template. The row keeps `unavailable` so no later
 * wake retries a snapshot E2B already rejected. */
async function releaseUnusableSnapshot(pool: Pool, actor: Actor, runId: string, epoch: number, operationId: string) {
  const row = (await pool.query<{ filesystemSnapshotId: string | null }>(`UPDATE thread_machines SET "snapshotState"='unavailable',"restoreStartedAt"=NULL
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5 AND state='restore'
    RETURNING "filesystemSnapshotId"`, [runId, actor.userId, actor.workspaceId, epoch, operationId])).rows[0]
  if (row?.filesystemSnapshotId) await deleteAndClearSnapshot(pool, actor.userId, runId, row.filesystemSnapshotId)
}

/** One transition into `restore`: epoch + operation fence, the same task,
 * owner, workspace, repository and template kind, and a queued unstopped run.
 * Returns null when any guard no longer holds; the caller may then fall back
 * to the official template. A snapshot never crosses tasks. */
export async function restoreThreadMachineFromSnapshot(
  pool: Pool,
  actor: Actor,
  runId: string,
  leaseId: string,
  expected: { sandboxId: string | null; kind?: string | null },
  template: string,
  provider: Pick<typeof threadMachineProvider, 'create'>,
) {
  const transition = await writeTransaction(pool, async client => {
    const run = (await client.query(THREAD_MACHINE_SQL.restoreRun, [runId, actor.userId, actor.workspaceId])).rows[0]
    const machine = (await client.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
    const machineRepo = machine?.repoId
      ? (await client.query<{ repoPath: string; remoteUrl: string | null }>('SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2', [machine.repoId, actor.userId])).rows[0]
      : null
    const kind = expected.kind ?? cloudTemplateOrigin(template)?.kind ?? template
    const eligible = Boolean(run && machine && machine.state !== 'ended' && machine.workerLeaseId === leaseId &&
      machine.snapshotState === 'ready' && machine.filesystemSnapshotId &&
      threadSnapshotsEnabled() && isUnclaimedQueuedRun(run) &&
      machine.sandboxId === expected.sandboxId && (machine.issueId ?? null) === (run.issueId ?? null) &&
      threadMachineTemplateKind(machine) === kind && machineRepo &&
      machineRepo.repoPath === run.repoPath && machineRepo.remoteUrl === run.remoteUrl)
    if (!eligible) return undefined
    return (await client.query<ThreadMachineRecord & { filesystemSnapshotId: string }>(`UPDATE thread_machines SET state='restore',epoch=epoch+1,"sandboxId"=NULL,"operationId"=$4,
        "workerLeaseId"=$5,"workerLeaseUntil"=now()+interval '15 minutes',"restoreStartedAt"=now(),"lifecycleAt"=now()+interval '2 minutes',${COMPUTE_SECONDS_SQL},
        lifecycle=(lifecycle-'pausedAt'-'creationProof'-'creationMissingAt')||jsonb_build_object('phase','restore_requested','owner','run-recovery','failures',0)
          ||CASE WHEN $8::boolean THEN '{"creationProof":"lease_v1"}'::jsonb ELSE '{}'::jsonb END
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "workerLeaseId"=$5 AND state<>'ended'
        AND "sandboxId" IS NOT DISTINCT FROM $6::text AND "snapshotState"='ready' AND "filesystemSnapshotId"=$7
      RETURNING *`, [runId, actor.userId, actor.workspaceId, randomUUID(), leaseId, expected.sandboxId, machine.filesystemSnapshotId, isCloudEdition()])).rows[0]
  })
  if (!transition) return null
  const metadata = { application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: transition.operationId }
  try {
    const sandbox = await threadLifecycleProvider.createFromSnapshot(transition.filesystemSnapshotId, transition.operationId, metadata, actor.userId)
    return { sandbox, machine: transition }
  } catch (error) {
    // Missing geometry is an unresolved historical snapshot, not a provider
    // refusal. Preserve its filesystem and stop before replacing its checkout.
    if (!isE2bSnapshotUnusable(error)) throw error
    if (!await e2bSnapshotFallbackSafe(pool, actor.userId, transition.operationId)) throw error
    await releaseUnusableSnapshot(pool, actor, runId, transition.epoch, transition.operationId)
    const replaced = await replaceGoneSandbox(pool, runId, template, leaseId)
    // error-cause: the unusable snapshot is already recorded; this new error reports that the lease moved away
    if (!replaced) throw new ComputerError(409, 'Thread provisioning cancelled')
    const fallback = { application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: replaced.operationId }
    const sandbox = await provider.create(replaced.snapshotId, replaced.operationId, fallback, actor.userId)
    return { sandbox, machine: replaced }
  }
}
