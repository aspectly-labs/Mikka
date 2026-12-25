import type { ThreadMachineFence } from './thread-machines'
import {
  isTerminalRunStatus, isTimestampLive, timestampMs,
  type E2bProviderInfo, type InstantValue,
  type ThreadLifecycleDecision, type ThreadMachineLifecycleMetadata,
} from './machine-types'

export const THREAD_MACHINE_IDLE_MS = 2 * 60_000
export const THREAD_MACHINE_PROVIDER_MS = 15 * 60_000
export const THREAD_MACHINE_REFRESH_MS = 5 * 60_000
export const THREAD_MACHINE_RETENTION_MS = 7 * 24 * 60 * 60_000
export const CLOSED_TASK_RETENTION_MS = 60 * 60_000
export const THREAD_MACHINE_STOP_GRACE_MS = 30_000
/** A restore with no live provisioning lease wakes at this cadence; the
 * persisted operationId lets the same callback recover a lost create ACK. */
export const THREAD_MACHINE_RESTORE_MS = 2 * 60_000

export type ThreadLifecycleMetadata = ThreadMachineLifecycleMetadata
export type ThreadLifecycleRow = {
  runId: string; ownerId: string; workspaceId: string; epoch: number
  snapshotId?: string; sandboxId: string | null; state: string; deviceId: string | null; operationId?: string
  workerLeaseId?: string | null; workerLeaseUntil: InstantValue; leaseExpiresAt: InstantValue; lastActiveAt: InstantValue
  runningSince: InstantValue; computeSeconds: string | number; lifecycleAt: InstantValue
  /** PostgreSQL text preserves the microseconds lost by pg's Date decoder. */
  lifecycleAtVersion: string | null
  lifecycle: ThreadLifecycleMetadata; status: string; stopRequestedAt: InstantValue
  pauseReason?: string | null; safeExit?: boolean; stopReason?: string | null
  /** Human review is a separate absolute lease; it never renews execution. */
  reviewExpiresAt?: InstantValue
  issueId: string | null; taskClosed: boolean; checkpointReady: boolean
  filesystemSnapshotId?: string | null; snapshotState?: string | null; restoreStartedAt?: InstantValue
  /** #2926 composer's Keep awake: the person's switch, honoured on the idle
   * sleep decision only — lease loss and run ends still pause the machine. */
  keepAwake?: boolean
}

export const fenceOf = (row: ThreadLifecycleRow): ThreadMachineFence => ({ epoch: row.epoch, sandboxId: row.sandboxId })
export const pendingCreation = (row: ThreadLifecycleRow) => Boolean(row.workerLeaseId || row.workerLeaseUntil
  || row.lifecycle.phase === 'create_requested' || row.lifecycle.phase === 'restore_requested' || row.lifecycle.creationMissingAt != null)
export const canParkObservedPaused = (row: ThreadLifecycleRow, now: number) =>
  isTerminalRunStatus(row.status)
  || (row.status === 'queued' && !isTimestampLive(row.leaseExpiresAt, now))
  || (row.status === 'paused' && row.pauseReason === 'quota_exhausted' && Boolean(row.safeExit))

/** Status/heartbeat alone never proves that a native process has exited. A
 * terminal receipt can park; only its matching uploaded checkpoint can retire. */
export function threadMachineLifecycleDecision(row: ThreadLifecycleRow, provider: E2bProviderInfo | null, now: number): ThreadLifecycleDecision {
  const bootstrap = isTimestampLive(row.workerLeaseUntil, now)
  if (row.state === 'ended') {
    if (row.sandboxId) return { action: 'retire', at: null, reason: 'retirement' }
    return { action: 'wait', at: bootstrap ? timestampMs(row.workerLeaseUntil) + 1 : null,
      reason: pendingCreation(row) ? 'creation_cleanup_unconfirmed' : 'retirement' }
  }
  // A restore owns no sandbox while it rebuilds one from the task's own
  // snapshot. A live provisioning lease is normal; without one the persisted
  // operation is left to the lost-create reconciler. A closed task stops the
  // restore instead of retaining the image.
  if (row.state === 'restore') {
    if (row.taskClosed && !row.stopRequestedAt) return { action: 'stop', at: now + THREAD_MACHINE_STOP_GRACE_MS, reason: 'task_closed' }
    if (bootstrap) return { action: 'wait', at: Math.min(timestampMs(row.workerLeaseUntil) + 1, now + THREAD_MACHINE_REFRESH_MS), reason: 'provisioning' }
    const restoreAt = timestampMs(row.restoreStartedAt)
    return { action: 'wait', at: restoreAt ? restoreAt + THREAD_MACHINE_RESTORE_MS : now + THREAD_MACHINE_REFRESH_MS, reason: 'provisioning' }
  }
  if (!row.sandboxId) return { action: 'wait', at: bootstrap ? timestampMs(row.workerLeaseUntil) + 1 : null,
    reason: bootstrap ? 'provisioning' : pendingCreation(row) ? 'creation_cleanup_unconfirmed' : 'provider_missing' }
  const terminal = isTerminalRunStatus(row.status)
  if (provider?.state === 'missing' && !bootstrap) return { action: 'missing',
    at: row.lifecycle.providerMissingAt == null || now < row.lifecycle.providerMissingAt + THREAD_MACHINE_STOP_GRACE_MS
      ? (row.lifecycle.providerMissingAt ?? now) + THREAD_MACHINE_STOP_GRACE_MS : null, reason: 'provider_missing' }
  if (!terminal && row.stopRequestedAt) {
    const stopAt = timestampMs(row.stopRequestedAt) + THREAD_MACHINE_STOP_GRACE_MS
    return { action: now >= stopAt ? 'pause' : provider?.state === 'running' ? 'keep' : 'wait', at: stopAt,
      reason: now >= stopAt ? 'stop_unacknowledged' : 'stop_pending' }
  }
  if (bootstrap) return { action: provider?.state === 'running' ? 'keep' : 'wait', at: Math.min(timestampMs(row.workerLeaseUntil) + 1, now + THREAD_MACHINE_REFRESH_MS), reason: 'provisioning' }
  const handoffUntil = row.lifecycle.handoffUntil
  if (row.lifecycle.phase === 'handoff' && row.lifecycle.handoffRunId && handoffUntil && handoffUntil > now && !row.stopRequestedAt && !row.taskClosed)
    return { action: 'wait', at: handoffUntil, reason: 'stage_handoff' }
  // A quota completion deliberately leaves status=paused with no run lease.
  // It is waiting for account recovery, not a crashed/abandoned execution.
  const quotaWait = row.status === 'paused' && row.pauseReason === 'quota_exhausted'
  const reviewExpiry = timestampMs(row.reviewExpiresAt)
  const reviewing = reviewExpiry > now && !row.stopRequestedAt && !row.taskClosed
    && row.stopReason !== 'device_lost' && row.safeExit
    && (row.status === 'succeeded' || row.status === 'failed' || quotaWait)
  if (reviewing && row.lifecycle.phase === 'review_resume_requested')
    return { action: 'wait', at: reviewExpiry, reason: 'human_review_resume' }
  if (reviewing && provider?.state === 'running') return { action: 'keep', at: reviewExpiry, reason: 'human_review' }
  if (quotaWait && !row.taskClosed && provider?.state === 'running') return row.safeExit
    ? { action: 'pause', at: now, reason: 'quota_wait' }
    : { action: 'wait', at: provider.endAt && provider.endAt > now ? provider.endAt : null, reason: 'quota_safe_point_unverified' }
  if (!terminal && row.taskClosed)
    return { action: 'stop', at: now + THREAD_MACHINE_STOP_GRACE_MS, reason: 'task_closed' }
  if (!terminal && !quotaWait && row.status !== 'queued' && !isTimestampLive(row.leaseExpiresAt, now))
    return { action: 'recover', at: now + THREAD_MACHINE_STOP_GRACE_MS, reason: 'execution_lease_lost' }
  if (!terminal && !quotaWait && row.status !== 'queued' && provider?.state === 'paused')
    return { action: 'stop', at: now + THREAD_MACHINE_STOP_GRACE_MS, reason: 'provider_paused' }
  if (provider?.state === 'paused' || (!provider && row.state === 'paused')) {
    const pausedAt = row.lifecycle.pausedAt ?? now
    const retireAt = pausedAt + (row.taskClosed ? CLOSED_TASK_RETENTION_MS : THREAD_MACHINE_RETENTION_MS)
    if (now >= retireAt) {
      if (terminal && row.taskClosed && row.checkpointReady) return { action: 'retire', at: null, reason: 'retention_elapsed' }
      // The task may own the only copy of its work. An expired retention timer
      // asks for evidence; it cannot manufacture permission to destroy bytes.
      return { action: 'wait', at: null, reason: !row.taskClosed && row.checkpointReady ? 'native_archive_unverified' : 'checkpoint_unverified' }
    }
    return { action: 'wait', at: retireAt, reason: 'paused_retention' }
  }
  if (terminal) return { action: 'pause', at: now, reason: 'run_ended' }
  if (row.status === 'queued' && !isTimestampLive(row.leaseExpiresAt, now)) {
    const idleAt = timestampMs(row.lastActiveAt) + THREAD_MACHINE_IDLE_MS
    if (row.keepAwake) return { action: 'keep', at: now + THREAD_MACHINE_REFRESH_MS, reason: 'unclaimed_idle' }
    return { action: now >= idleAt ? 'pause' : 'keep', at: Math.min(idleAt, now + THREAD_MACHINE_REFRESH_MS), reason: 'unclaimed_idle' }
  }
  return { action: 'keep', at: now + THREAD_MACHINE_REFRESH_MS, reason: 'active_run' }
}
