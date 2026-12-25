import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { matchesRepositoryAdmission } from '../repository-admission'
import { ComputerError, TaskWorkspaceArchiveUnavailable } from '../computer/store'
import { jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import { releaseOwnedCloudflareTaskMachine } from '../eve/cloudflare-task-bridge'
import { verifiedMachineQuota, type TaskMachineActor } from './sponsored-task'
import { admittedTaskCompute, allocatedTaskProvider, previousTaskComputeSource } from './task-compute-provider'
import type { TaskWorkspaceArchiveScope } from './task-workspace-archive-store'
import { portableTaskArchiveEnabled } from './e2b-task-workspace-archive'
import { settleCloudflareCompute } from './cloudflare-compute-billing'
import { DEFAULT_MACHINE_SIZE, isMachineSize, machineSkuListPrice, MACHINE_GRACE_MS, MACHINE_RENEW_BEFORE_MS, provisionableMachineSize, type MachineSize } from './machine-pricing'
import { isTerminalRunStatus, isTimestampLive, parseSponsoredLifecycleState, timestampMs, type InstantValue, type SponsoredLifecycleState, type ThreadMachineLifecycleMetadata } from './machine-types'

export const sponsoredUnavailable = () => new ComputerError(409, 'Cloudflare task machine unavailable')
const unavailable = sponsoredUnavailable

export function rebindSponsoredRepositoryAdmission(
  actor: TaskMachineActor,
  run: { issueId: string; deviceId: string; agentId: string; repoPath: string; remoteUrl: string },
  definition: Record<string, any>,
  deviceId: string,
) {
  if (!definition.repositoryAdmission) return
  const a = definition.repositoryAdmission
  if (
    (a.workspaceId != null && a.workspaceId !== actor.workspaceId) ||
    !matchesRepositoryAdmission(a, {
      userId: actor.userId,
      issueId: run.issueId,
      deviceId: run.deviceId,
      agentId: run.agentId,
      remoteKey: run.repoPath,
      remoteUrl: run.remoteUrl,
      targetBranch: a.targetBranch,
      workspaceId: a.workspaceId,
      workspaceLinked: a.workspaceLinked,
      requestEventId: a.requestEventId,
    })
  )
    throw unavailable()
  definition.repositoryAdmission = { ...a, deviceId }
}

export async function resolveSponsoredComputeAndArchive(
  tx: PoolClient,
  actor: TaskMachineActor,
  runId: string,
  run: { issueId: string; repoPath: string; retryOf: string | null; questionContinuation: unknown; threadRelation: string | null; agentDefinition: any },
): Promise<{
  size: MachineSize
  provision: ReturnType<typeof provisionableMachineSize>
  metered: boolean
  portableSource?: { scope: TaskWorkspaceArchiveScope; runId: string; required: boolean }
}> {
  const compute = admittedTaskCompute(run.agentDefinition)
  if (!compute || compute.provider !== 'cloudflare') throw unavailable()
  const frozenSize = compute.sku?.provider === 'cloudflare' ? compute.sku.size : run.agentDefinition.taskMachine.size
  // The quota gate (#3080): an over-limit request is billed and started at the
  // largest default-quota size, with the request and reason kept in the record.
  const provision = provisionableMachineSize(isMachineSize(frozenSize) ? frozenSize : DEFAULT_MACHINE_SIZE, verifiedMachineQuota())
  if (compute.sku && (provision.adjusted || !machineSkuListPrice(compute.sku)))
    throw new ComputerError(503, 'Cloudflare task machine size is unavailable')
  const size: MachineSize = provision.size
  const scope = { ownerId: actor.userId, workspaceId: actor.workspaceId, issueId: run.issueId, repositoryKey: run.repoPath }
  const source = compute.sku && !run.retryOf && !run.questionContinuation
    ? await previousTaskComputeSource(tx, { ...scope, runId }) : null
  const needsSource = source && (allocatedTaskProvider(source) !== 'cloudflare' || (source.size !== null && source.size !== size) || source.capture === 'ready')
  if (needsSource && (source.capture !== 'ready' || !portableTaskArchiveEnabled()))
    throw new TaskWorkspaceArchiveUnavailable()
  // A new conversation Fork may use its selected attempt's archive, but
  // it does not require historical files once that archive was superseded.
  const portableSource = needsSource ? { scope, runId: source.runId, required: run.threadRelation !== 'fork' } : undefined
  return { size, provision, metered: Boolean(compute.sku), portableSource }
}

// A stdout frame is only a readiness notification. The final transaction
// additionally requires the very same token and device to have authenticated.
export async function waitForSponsoredRegistration(stdout: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stdout.getReader(),
    decoder = new TextDecoder()
  let buffered = ''
  const cancel = () => {
    void reader.cancel()
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) throw unavailable()
      buffered += decoder.decode(value, { stream: true })
      if (buffered.split('\n').includes('mikka-task-worker-registered')) return
      if (buffered.length > 4096) throw unavailable()
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/** Provider acknowledgement and the stored extension can be separated by a
 * crash. Repeat the same grant until the provider lease is confirmed. */
export async function applySponsoredDeadline(pool: Pool, actor: TaskMachineActor, runId: string, operationId: string, chunks: number) {
  await (await import('../eve/cloudflare-task-bridge')).extendOwnedTaskMachine(pool, actor, runId, operationId)
  await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredAppliedChunks',$5::int)
    WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "operationId"=$4
      AND ${jsonbSafeIntSql('lifecycle', 'sponsoredChunks')}=$5::int`, [runId, actor.userId, actor.workspaceId, operationId, chunks])
}

export type SponsoredReconciliation = {
  epoch: number; sandboxId: string | null; operationId?: string; state: string
  workerLeaseUntil: InstantValue; status: string; stopRequestedAt: unknown
  lifecycle: ThreadMachineLifecycleMetadata | Record<string, unknown>; taskClosed: boolean
}

export async function reconcileSponsoredTaskMachineImpl(
  pool: Pool,
  actor: TaskMachineActor,
  runId: string,
  row: SponsoredReconciliation,
  now: number,
  renewSponsoredMachine: (pool: Pool, actor: TaskMachineActor, runId: string, epoch: number, operationId: string, state: SponsoredLifecycleState, index: number, deadline: number) => Promise<{ until: number; unfunded: boolean }>,
): Promise<false | number> {
  const fence = { epoch: row.epoch, sandboxId: row.sandboxId }
  const terminal = isTerminalRunStatus(row.status)
  const state = parseSponsoredLifecycleState(row.lifecycle)
  // A funded machine has a grace period past its paid time: a late renewal
  // wake pays the missed chunks below instead of ending the thread.
  const expired = state.deadlineMs !== null && state.deadlineMs + (state.metered || state.unfunded ? 0 : MACHINE_GRACE_MS) <= now
  const settleStopped = async (chunks = state.chunks) => {
    if (!state.metered || !row.operationId || !state.size || chunks < 1) return
    await settleCloudflareCompute(pool, { provider: 'cloudflare', ownerId: actor.userId, workspaceId: actor.workspaceId,
      runId, operationId: row.operationId, index: chunks - 1, size: state.size }, false)
  }
  if (row.stopRequestedAt || row.taskClosed || (expired && !terminal && row.state !== 'paused')) {
    const { threadMachineAction } = await import('./thread-machines')
    await threadMachineAction(pool, actor, runId, 'end', fence)
    await settleStopped()
    return false
  }
  if (!terminal && row.state === 'starting' && isTimestampLive(row.workerLeaseUntil, now))
    return timestampMs(row.workerLeaseUntil)
  if (terminal && row.state === 'running' && row.sandboxId && (state.metered || portableTaskArchiveEnabled())) {
    const { parkThreadMachine } = await import('./thread-machines')
    const parked = await parkThreadMachine(pool, actor, runId, undefined, undefined, undefined, fence)
    if (!parked?.reviewHeldUntil) await settleStopped()
    return parked?.reviewHeldUntil ?? false
  }
  if (terminal || ['error', 'ended', 'paused'].includes(row.state)) {
    if (row.operationId && state.deadlineMs !== null)
      await releaseOwnedCloudflareTaskMachine(pool, actor, runId, row.operationId)
    await settleStopped()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const done = await client.query(
        `UPDATE thread_machines SET state=CASE WHEN state='ended' THEN state WHEN $6 THEN 'paused' ELSE state END,
        "computeSeconds"="computeSeconds"+COALESCE(GREATEST(0,EXTRACT(EPOCH FROM (clock_timestamp()-"runningSince")))::bigint,0),
        "runningSince"=NULL,"sandboxId"=CASE WHEN state='ended' THEN NULL ELSE "sandboxId" END,"workerLeaseId"=NULL,"workerLeaseUntil"=NULL,"lifecycleAt"=NULL
        WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND epoch=$4 AND "operationId"=$5 RETURNING "deviceId"`,
        [runId, actor.userId, actor.workspaceId, row.epoch, row.operationId, terminal],
      )
      if (done.rowCount && done.rows[0].deviceId)
        await client.query(
          `UPDATE device_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "boundDeviceId"=$1`,
          [done.rows[0].deviceId],
        )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    return false
  }
  // Prepaid machine time: just before the paid chunk ends, pay the next one from
  // Mikka 额度 and extend the lease, or stop the run when nothing can pay.
  if (row.operationId && state.chunks > 1 && state.appliedChunks !== state.chunks)
    await applySponsoredDeadline(pool, actor, runId, row.operationId, state.chunks)
  let until = state.deadlineMs, unfunded = state.unfunded, chunks = state.chunks
  // A late wake pays every missed chunk in order until the paid time is ahead of now again.
  while (until !== null && row.operationId && !unfunded && now >= until - MACHINE_RENEW_BEFORE_MS) {
    const renewed = await renewSponsoredMachine(pool, actor, runId, row.epoch, row.operationId, state, chunks, until)
    if (renewed.until === until && !renewed.unfunded) break
    ;({ until, unfunded } = renewed)
    chunks += 1
  }
  if (unfunded && state.metered) {
    // No next interval was authorized. Stop immediately after measurement;
    // the provider alarm remains the shutdown backstop for a lost response.
    const { threadMachineAction } = await import('./thread-machines')
    await threadMachineAction(pool, actor, runId, 'end', fence)
    await settleStopped(chunks)
    return false
  }
  // Unfunded: wake at the paid deadline to end the machine. Otherwise wake to renew (never sooner than 5 s).
  if (until === null) return false
  // The common run-recovery claim persists the next wake. The DO's hard
  // alarm independently stops the machine if the application disappears.
  return unfunded ? until : Math.max(now + 5_000, until - MACHINE_RENEW_BEFORE_MS)
}
