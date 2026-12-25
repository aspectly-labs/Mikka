import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Sandbox } from 'e2b'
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
  COMPUTE_SECONDS_SQL, isUnclaimedQueuedRun, THREAD_MACHINE_SQL, threadMachineArchiveProvider, type threadMachineProvider,
} from './thread-machines'

type ThreadSnapshotRow = {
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

export async function replaceGoneSandbox(query: Pick<Pool, 'query'>, runId: string, template: string, leaseId?: string) {
  const replaced = (await query.query<ThreadMachineRecord>(`UPDATE thread_machines SET "sandboxId"=NULL,"operationId"=$2,"snapshotId"=$4,"templateKind"=$5,state='starting',"restoreStartedAt"=NULL,
      "environmentSnapshotId"=NULL,${COMPUTE_SECONDS_SQL}
    WHERE "runId"=$1 AND state<>'ended' AND ($3::uuid IS NULL OR "workerLeaseId"=$3) RETURNING *`, [runId, randomUUID(), leaseId ?? null, template, cloudTemplateOrigin(template)?.kind ?? null])).rows[0]
  if (replaced) taskActivityChanged(query, runId)
  return replaced
}

async function releaseSupersededThreadSnapshots(client: Pick<PoolClient, 'query'>, actor: Actor, issueId: string | null,
  runId: string, keepSnapshotId: string) {
  if (!issueId) return
  const { rows } = await client.query<{ runId: string; filesystemSnapshotId: string }>(`SELECT "runId","filesystemSnapshotId" FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "issueId"=$3 AND "runId"<>$4
      AND "filesystemSnapshotId" IS NOT NULL AND "filesystemSnapshotId"<>$5`, [actor.userId, actor.workspaceId, issueId, runId, keepSnapshotId])
  for (const row of rows) {
    if (await tryDeleteSnapshot(actor.userId, row.filesystemSnapshotId)) {
      await client.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
        WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [row.runId, row.filesystemSnapshotId])
    }
  }
}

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

export async function releaseEndedThreadSnapshot(pool: Pool, actor: Actor, runId: string, snapshotId: string) {
  const shared = await pool.query(`SELECT 1 FROM thread_machines
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "filesystemSnapshotId"=$3 AND "runId"<>$4 LIMIT 1`,
  [actor.userId, actor.workspaceId, snapshotId, runId])
  if (!shared.rowCount && !await tryDeleteSnapshot(actor.userId, snapshotId)) return
  await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL,"snapshotState"='none'
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "filesystemSnapshotId"=$4`,
  [runId, actor.userId, actor.workspaceId, snapshotId])
}

export async function takeThreadSnapshot(client: PoolClient, actor: Actor, runId: string, machine: ThreadSnapshotRow) {
  if (machine.snapshotState === 'creating') { await reconcileCreatingSnapshot(client, actor, runId, machine); return }
  if (machine.snapshotState !== 'none' && machine.snapshotState !== 'failed') return
  if (machine.snapshotState === 'none') {
    // boundary-fallback: E2B listSnapshots failure does not block pausing billable compute
    const existing = await threadLifecycleProvider.listSnapshots(machine.sandboxId, actor.userId, threadSnapshotName(runId)).catch(() => null)
    if (existing) {
      if (existing.length === 1) { await adoptThreadSnapshot(client, actor, runId, machine, existing[0].snapshotId); return }
      if (existing.length > 1) { await markThreadSnapshotFailed(client, runId, machine); return }
    }
  }
  // boundary-fallback: E2B sandbox info lookup failure skips optional snapshot so pause proceeds
  const observed = await threadLifecycleProvider.info(machine.sandboxId, actor.userId).catch(() => null)
  if (!observed || observed.state !== 'running') return
  try {
    const sandbox = await threadMachineArchiveProvider.connectRunning(actor.userId, machine.sandboxId, client)
    if ((await sandbox.commands.run(credentialScrubCommand(), { user: 'root', timeoutMs: 20_000 })).exitCode !== 0)
      throw new Error('Thread credential scrub failed')
  } catch {
    await markThreadSnapshotFailed(client, runId, machine)
    return
  }
  const operationId = randomUUID(), staleSnapshotId = machine.filesystemSnapshotId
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
      if (staleSnapshotId && staleSnapshotId !== created.snapshotId) await tryDeleteSnapshot(actor.userId, staleSnapshotId)
      await releaseSupersededThreadSnapshots(client, actor, machine.issueId, runId, created.snapshotId)
    }
  } catch {
    await reconcileCreatingSnapshot(client, actor, runId, machine)
  }
}

async function releaseUnusableSnapshot(pool: Pool, actor: Actor, runId: string, epoch: number, operationId: string) {
  const row = (await pool.query<{ filesystemSnapshotId: string | null }>(`UPDATE thread_machines SET "snapshotState"='unavailable',"restoreStartedAt"=NULL
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5 AND state='restore'
    RETURNING "filesystemSnapshotId"`, [runId, actor.userId, actor.workspaceId, epoch, operationId])).rows[0]
  if (row?.filesystemSnapshotId && await tryDeleteSnapshot(actor.userId, row.filesystemSnapshotId)) {
    await pool.query(`UPDATE thread_machines SET "filesystemSnapshotId"=NULL,"snapshotOperationId"=NULL,"snapshotTakenAt"=NULL
      WHERE "runId"=$1 AND "filesystemSnapshotId"=$2`, [runId, row.filesystemSnapshotId])
  }
}

export async function restoreThreadMachineFromSnapshot(
  pool: Pool, actor: Actor, runId: string, leaseId: string,
  expected: { sandboxId: string | null; kind?: string | null }, template: string,
  provider: Pick<typeof threadMachineProvider, 'create'>,
) {
  const client = await connectForCommitEffects(pool)
  let transition: (ThreadMachineRecord & { filesystemSnapshotId: string }) | undefined
  try {
    await client.query('BEGIN')
    const run = (await client.query(THREAD_MACHINE_SQL.restoreRun, [runId, actor.userId, actor.workspaceId])).rows[0]
    const machine = (await client.query<ThreadMachineRecord>('SELECT * FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR UPDATE', [runId, actor.userId, actor.workspaceId])).rows[0]
    const machineRepo = machine?.repoId
      ? (await client.query<{ repoPath: string; remoteUrl: string | null }>('SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1 AND "userId"=$2', [machine.repoId, actor.userId])).rows[0]
      : null
    const kind = expected.kind ?? cloudTemplateOrigin(template)?.kind ?? template
    const eligible = Boolean(run && machine && machine.state !== 'ended' && machine.workerLeaseId === leaseId &&
      machine.snapshotState === 'ready' && machine.filesystemSnapshotId && threadSnapshotsEnabled() && isUnclaimedQueuedRun(run) &&
      machine.sandboxId === expected.sandboxId && (machine.issueId ?? null) === (run.issueId ?? null) &&
      threadMachineTemplateKind(machine) === kind && machineRepo &&
      machineRepo.repoPath === run.repoPath && machineRepo.remoteUrl === run.remoteUrl)
    if (!eligible) { await client.query('COMMIT'); return null }
    transition = (await client.query<ThreadMachineRecord & { filesystemSnapshotId: string }>(`UPDATE thread_machines SET state='restore',epoch=epoch+1,"sandboxId"=NULL,"operationId"=$4,
        "workerLeaseId"=$5,"workerLeaseUntil"=now()+interval '15 minutes',"restoreStartedAt"=now(),"lifecycleAt"=now()+interval '2 minutes',${COMPUTE_SECONDS_SQL},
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
    if (!isE2bSnapshotUnusable(error)) throw error
    if (!await e2bSnapshotFallbackSafe(pool, actor.userId, transition.operationId)) throw error
    await releaseUnusableSnapshot(pool, actor, runId, transition.epoch, transition.operationId)
    const replaced = await replaceGoneSandbox(pool, runId, template, leaseId)
    // error-cause: the unusable snapshot is already recorded; this new error reports that the lease moved away
    if (!replaced) throw new ComputerError(409, 'Thread provisioning cancelled')
    const sandbox = await provider.create(replaced.snapshotId, replaced.operationId, { ...metadata, operationId: replaced.operationId }, actor.userId)
    return { sandbox, machine: replaced }
  }
}

export async function createFromEnvironmentOrTemplate(
  pool: Pool, actor: Actor, runId: string, leaseId: string,
  provider: Pick<typeof threadMachineProvider, 'create'> & { selectEnvironmentSnapshot?: typeof import('../project-resources/environment-snapshots').readyEnvironmentSnapshot },
  selectEnvironmentSnapshot: boolean, run: any, machine: ThreadMachineRecord, freshTemplate: () => string,
  onPreparingEnvironment: () => void,
): Promise<{ sandbox: Sandbox; machine: ThreadMachineRecord }> {
  const metadata = () => ({ application: 'mikka-thread', workspaceId: actor.workspaceId, runId, operationId: machine.operationId })
  let candidate: { id: string; providerId: string } | null = null
  const execution = run.agentDefinition?.projectExecution
  if ((selectEnvironmentSnapshot || machine.environmentSnapshotId) && execution?.environment && execution.repositoryClone === 'start') {
    const { readyEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
    candidate = await (provider.selectEnvironmentSnapshot ?? readyEnvironmentSnapshot)({
      workspaceId: actor.workspaceId, userId: actor.userId, environmentId: execution.environment.id,
      revision: execution.environment.revision, templateId: machine.snapshotId,
    })
  }
  if (machine.environmentSnapshotId && machine.environmentSnapshotId !== candidate?.id) {
    machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
    if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    candidate = null
  }
  let started: Sandbox | undefined
  if (candidate) {
    const reserved = await pool.query(`UPDATE thread_machines SET "environmentSnapshotId"=$3 WHERE "runId"=$1
      AND "workerLeaseId"=$2 AND "operationId"=$4 AND state<>'ended' AND "sandboxId" IS NULL RETURNING "runId"`,
    [runId, leaseId, candidate.id, machine.operationId])
    if (!reserved.rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    machine.environmentSnapshotId = candidate.id
    try {
      started = await threadLifecycleProvider.createFromSnapshot(candidate.providerId, machine.operationId, metadata(), actor.userId, machine.snapshotId)
    } catch (error) {
      if (!isE2bSnapshotUnusable(error)) throw error
      if (!await e2bSnapshotFallbackSafe(pool, actor.userId, machine.operationId)) throw error
      const cacheKind = cloudTemplateOrigin(machine.snapshotId)?.kind
      if (execution?.environment && (cacheKind === 'claude' || cacheKind === 'codex')) {
        const { rebuildMissingEnvironmentSnapshot } = await import('../project-resources/environment-snapshots')
        // boundary-fallback: scheduling environment snapshot rebuild is advisory and must not block official template fallback
        await rebuildMissingEnvironmentSnapshot(actor.userId, {
          workspaceId: actor.workspaceId, environmentId: execution.environment.id, templateKind: cacheKind,
        }, candidate.id, execution.environment.revision).catch(() => undefined)
      }
      machine = await replaceGoneSandbox(pool, runId, freshTemplate(), leaseId)
      // error-cause: the 409 reports a lost provisioning lease during the template fallback.
      if (!machine) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
  }
  if (!started && execution?.environment) {
    const { beginTaskEnvironmentPreparation } = await import('../project-resources/cloudflare-environment-snapshot')
    if (await beginTaskEnvironmentPreparation(pool, actor, runId, 'e2b')) onPreparingEnvironment()
  }
  started ??= await provider.create(machine.snapshotId, machine.operationId, metadata(), actor.userId)
  return { sandbox: started, machine }
}
