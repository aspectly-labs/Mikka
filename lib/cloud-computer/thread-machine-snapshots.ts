import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { connectForCommitEffects } from '../db/commit-effects'
import { taskActivityChanged } from '../factory/activity-live'
import { ComputerError } from '@/lib/computer/store'
import { cloudTemplateOrigin, threadMachineTemplateKind } from '@/lib/cloud-template-models'
import { credentialScrubCommand } from '@mikka/protocol/credential-globs'
import { e2bSnapshotFallbackSafe } from './e2b-compute-billing'
import { threadLifecycleProvider, threadSnapshotName, threadSnapshotsEnabled } from './thread-lifecycle-provider'
import type { Actor } from './subagents'
import { isE2bSnapshotUnusable, type ThreadMachineRecord } from './machine-types'
import {
  isUnclaimedQueuedRun,
  threadMachineArchiveProvider,
  type threadMachineProvider,
  type ThreadMachineSql,
} from './thread-machine-shared'

export type ThreadSnapshotRow = {
  sandboxId: string; epoch: number; issueId: string | null
  snapshotState: string; snapshotOperationId: string | null; filesystemSnapshotId: string | null
}

/**
 * Forgets a thread's lost sandbox so a new one is created for the same thread
 * (orchestration.md § 4): a new operation ID, the running interval closed.
 * With a lease, only that lease's row is reset.
 */
export async function replaceGoneSandbox(query: Pick<Pool, 'query'>, runId: string, template: string, leaseId?: string) {
  const replaced = (await query.query<ThreadMachineRecord>(`UPDATE thread_machines SET "sandboxId"=NULL,"operationId"=$2,"snapshotId"=$4,"templateKind"=$5,state='starting',"restoreStartedAt"=NULL,
      "environmentSnapshotId"=NULL,
      "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL
    WHERE "runId"=$1 AND state<>'ended' AND ($3::uuid IS NULL OR "workerLeaseId"=$3) RETURNING *`, [runId, randomUUID(), leaseId ?? null, template, cloudTemplateOrigin(template)?.kind ?? null])).rows[0]
  if (replaced) taskActivityChanged(query, runId)
  return replaced
}

/** Delete snapshots this run superseded. A failure keeps the old reference so
 * account cleanup can retry it; a not-found result is already gone. */
async function releaseSupersededThreadSnapshots(client: Pick<PoolClient, 'query'>, actor: Actor, issueId: string | null,
  runId: string, keepSnapshotId: string) {
  if (!issueId) return
  const rows = (await client.query<{ runId: string; filesystemSnapshotId: string }>(`SELECT "runId","filesystemSnapshotId" FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "issueId"=$3 AND "runId"<>$4
      AND "filesystemSnapshotId" IS NOT NULL AND "filesystemSnapshotId"<>$5`, [actor.userId, actor.workspaceId, issueId, runId, keepSnapshotId])).rows
  for (const row of rows) {
    try {
      await threadLifecycleProvider.deleteSnapshot(row.filesystemSnapshotId, actor.userId)
      await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
        WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [row.runId, row.filesystemSnapshotId])
    } catch {
      // boundary-fallback: E2B deleteSnapshot failure keeps DB reference so account cleanup can retry superseded snapshot
    }
  }
}

/** Adopt one exact per-run image and supersede older task images. */
async function adoptThreadSnapshot(client: Pick<PoolClient, 'query'>, actor: Actor, runId: string, machine: ThreadSnapshotRow, snapshotId: string) {
  const updated = await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=$3,"snapshotTakenAt"=now(),"snapshotState"='ready'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState" IN ('none','creating') AND state<>'ended'
    RETURNING "runId"`, [runId, machine.epoch, snapshotId, machine.sandboxId])
  if (!updated.rowCount) return false
  await releaseSupersededThreadSnapshots(client, actor, machine.issueId, runId, snapshotId)
  return true
}

async function markThreadSnapshotFailed(client: Pick<PoolClient, 'query'>, runId: string, machine: ThreadSnapshotRow) {
  await client.query(`UPDATE thread_machines SET "snapshotState"='failed'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$3 AND "snapshotState" IN ('none','creating') AND state<>'ended'`,
  [runId, machine.epoch, machine.sandboxId])
}

/** A snapshot whose create response was lost may exist under this run's exact
 * name. One match is adopted, zero or several are a recorded failure; a failed
 * listing leaves `creating` so a later pass reconciles instead of taking a
 * second snapshot. DB state, never provider metadata, remains the source. */
export async function reconcileCreatingSnapshot(client: Pick<PoolClient, 'query'>, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  let found
  try { found = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)) }
  catch {
    // boundary-fallback: E2B listSnapshots failure leaves creating state for later reconciliation instead of taking a duplicate snapshot
    return false
  }
  if (found.length === 1) return adoptThreadSnapshot(client, actor, runId, machine, found[0].snapshotId)
  await markThreadSnapshotFailed(client, runId, machine)
  return true
}

/** Retirement is the end of the task's VM and its snapshots. A snapshot still
 * referenced by another row of the same task is kept for that row; otherwise
 * an acknowledged delete clears this row. A failed delete keeps the reference
 * so account cleanup can retry it. */
export async function releaseEndedThreadSnapshot(pool: Pool, actor: Actor, runId: string, snapshotId: string) {
  const shared = await pool.query(`SELECT 1 FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "filesystemSnapshotId"=$3 AND "runId"<>$4 LIMIT 1`,
  [actor.userId, actor.workspaceId, snapshotId, runId])
  if (!shared.rowCount) {
    try { await threadLifecycleProvider.deleteSnapshot(snapshotId, actor.userId) }
    catch {
      // boundary-fallback: E2B deleteSnapshot failure preserves DB reference so account cleanup can retry retired snapshot
      return
    }
  }
  await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "filesystemSnapshotId"=$4`,
  [runId, actor.userId, actor.workspaceId, snapshotId])
}

/** Snapshot the task's filesystem only after its native process exited and the
 * credential paths are removed. A failure never fails the pause: the next run
 * takes a new snapshot. `creating` is persisted before provider I/O so a lost
 * ACK is reconciled, not repeated. */
export async function takeThreadSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  if (machine.snapshotState === 'creating') { await reconcileCreatingSnapshot(client, actor, runId, machine); return }
  if (machine.snapshotState !== 'none' && machine.snapshotState !== 'failed') return
  // A park transaction can roll back after the provider created the image
  // (a pause failure). The exact per-run name recovers that image instead of
  // taking a second one. A failed listing proceeds; storage cannot block pause.
  if (machine.snapshotState === 'none') {
    // boundary-fallback: E2B listSnapshots failure does not block pausing billable compute
    const existing = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)).catch(() => null)
    if (existing) {
      if (existing.length === 1) { await adoptThreadSnapshot(client, actor, runId, machine, existing[0].snapshotId); return }
      if (existing.length > 1) { await markThreadSnapshotFailed(client, runId, machine); return }
    }
  }
  // Connecting would resume a provider-paused VM. Leave the snapshot to the
  // next run, which resumes it and parks again.
  // boundary-fallback: E2B sandbox info lookup failure skips optional snapshot so pause proceeds
  const observed = await threadLifecycleProvider.info(machine.sandboxId, actor.userId).catch(() => null)
  if (!observed || observed.state !== 'running') return
  try {
    const sandbox = await threadMachineArchiveProvider.connectRunning(actor.userId, machine.sandboxId, client)
    const scrubbed = await sandbox.commands.run(credentialScrubCommand(), { user: 'root', timeoutMs: 20_000 })
    if (scrubbed.exitCode !== 0) throw new Error('Thread credential scrub failed')
  } catch {
    // Never snapshot a filesystem that may still hold a credential.
    await markThreadSnapshotFailed(client, runId, machine)
    return
  }
  const operationId = randomUUID()
  const staleSnapshotId = machine.filesystemSnapshotId
  const intent = await client.query(`UPDATE thread_machines SET "snapshotOperationId"=$3,"snapshotState"='creating'
    WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotState" IN ('none','failed') AND state<>'ended' RETURNING "runId"`,
  [runId, machine.epoch, operationId, machine.sandboxId])
  if (!intent.rowCount) return
  try {
    const created = await threadLifecycleProvider.createSnapshot(machine.sandboxId, actor.userId, threadSnapshotName(runId))
    const updated = await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=$3,"snapshotTakenAt"=now(),"snapshotState"='ready'
      WHERE "runId"=$1 AND epoch=$2 AND "sandboxId"=$4 AND "snapshotOperationId"=$5 AND state<>'ended' RETURNING "runId"`,
    [runId, machine.epoch, created.snapshotId, machine.sandboxId, operationId])
    if (updated.rowCount) {
      // A stale image from before a restore is replaced by this newer one.
      if (staleSnapshotId && staleSnapshotId !== created.snapshotId) {
        try { await threadLifecycleProvider.deleteSnapshot(staleSnapshotId, actor.userId) }
        catch {
          // boundary-fallback: E2B deleteSnapshot failure on superseded pre-restore snapshot cannot block pause; account cleanup retries
        }
      }
      await releaseSupersededThreadSnapshots(client, actor, machine.issueId, runId, created.snapshotId)
    }
  } catch {
    await reconcileCreatingSnapshot(client, actor, runId, machine)
  }
}

/** Record an unusable snapshot and delete it best-effort, then let the caller
 * rebuild from the official template. The row keeps `unavailable` so no later
 * wake retries a snapshot E2B already rejected. */
async function releaseUnusableSnapshot(pool: Pool, actor: Actor, runId: string, epoch: number, operationId: string) {
  const row = (await pool.query<{ filesystemSnapshotId: string | null }>(`UPDATE thread_machines SET "snapshotState"='unavailable',"restoreStartedAt"=NULL
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5 AND state='restore'
    RETURNING "filesystemSnapshotId"`, [runId, actor.userId, actor.workspaceId, epoch, operationId])).rows[0]
  if (!row?.filesystemSnapshotId) return
  try {
    await threadLifecycleProvider.deleteSnapshot(row.filesystemSnapshotId, actor.userId)
    await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL
      WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [runId, row.filesystemSnapshotId])
  } catch {
    // boundary-fallback: E2B deleteSnapshot failure keeps DB reference so account cleanup retries unusable snapshot
  }
}

/** One transition into `restore`: epoch + operation fence, the same task,
 * owner, workspace, repository and template kind, and a queued unstopped run.
 * Returns null when any guard no longer holds; the caller may then fall back
 * to the official template. A snapshot never crosses tasks. */
export async function restoreThreadMachineFromSnapshotImpl(
  pool: Pool,
  actor: Actor,
  runId: string,
  leaseId: string,
  expected: { sandboxId: string | null; kind?: string | null },
  template: string,
  provider: Pick<typeof threadMachineProvider, 'create'>,
  queries: Pick<ThreadMachineSql, 'restoreRun'>,
) {
  const client = await connectForCommitEffects(pool)
  let transition: (ThreadMachineRecord & { filesystemSnapshotId: string }) | undefined
  try {
    await client.query('BEGIN')
    const run = (await client.query(queries.restoreRun, [runId, actor.userId, actor.workspaceId])).rows[0]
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
    if (!eligible) { await client.query('COMMIT'); return null }
    transition = (await client.query<ThreadMachineRecord & { filesystemSnapshotId: string }>(`UPDATE thread_machines SET state='restore',epoch=epoch+1,"sandboxId"=NULL,"operationId"=$4,
        "workerLeaseId"=$5,"workerLeaseUntil"=now()+interval '15 minutes',"restoreStartedAt"=now(),"lifecycleAt"=now()+interval '2 minutes',
        "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),"runningSince"=NULL,
        lifecycle=(lifecycle-'pausedAt')||jsonb_build_object('phase','restore_requested','owner','run-recovery','failures',0)
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "workerLeaseId"=$5 AND state<>'ended'
        AND "sandboxId" IS NOT DISTINCT FROM $6::text AND "snapshotState"='ready' AND "filesystemSnapshotId"=$7
      RETURNING *`, [runId, actor.userId, actor.workspaceId, randomUUID(), leaseId, expected.sandboxId, machine.filesystemSnapshotId])).rows[0]
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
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
