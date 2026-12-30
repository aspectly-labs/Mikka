import 'server-only'
import { queuedLocalStopPredicate } from './tenant-data/thread-bindings'
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { subscriptionPreflightSchema } from '@mikka/protocol/harness'
import type { RunReport } from '@mikka/protocol/run'
import { wakeCoordinatorAfterCommit } from '@/lib/coordinator/wake-after-commit'
import { db } from '@/lib/db'
import { agentRuns, devices } from '@/lib/db/schema'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { runFinishedEvent } from '@/lib/coordinator-events'
import { revokeRunTokens } from '@/lib/mcp/worker'
import { stopRecordingsAfter } from '@/lib/captures/run-end'
import { DEVICE_STAYED_OFFLINE, LEASED_RUN_STATUSES } from '@/lib/run-retry'
import { afterRunEnded } from '@/lib/run-completion-effects'
import messages from '@/messages/zh-CN.json'
import { runListChanged } from './live/lists'
import { runChanged } from './live/panels'
import { serverRunFailure } from './run-failure-details'

export type LeaseRun = typeof agentRuns.$inferSelect

/** A terminal state change can find its old completion event already stored.
 * Register its owner wake on the same transaction: a new event uses the same
 * commit key, and a real rollback discards both registrations. */
export async function recordTerminalEvent(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], event: ReturnType<typeof runFinishedEvent>) {
  await recordCoordinatorEvent(tx, event)
  wakeCoordinatorAfterCommit(tx, event.userId)
}

/** Recheck the lease or queued stop after competing claims, renewals and
 * cancellations. An expired local attempt is terminal even after reconnect. */
export async function endLostRun(run: LeaseRun, now: Date, error: string | null) {
  const status = error === null ? 'stopped' : 'failed'
  const ended = await db.transaction(async tx => {
    if (run.status === 'queued') {
      // Registration takes the run lock first. Re-read machine custody after it.
      await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, run.id)).for('update')
    }
    const [ended] = await tx.update(agentRuns)
      .set({ status, pauseReason: null, resumeStatus: null, stopReason: 'device_lost',
        failureDetails: error === null ? null : serverRunFailure(run.id, now), error, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, run.id), eq(agentRuns.userId, run.userId), isNull(agentRuns.deletedAt),
        run.status === 'queued' ? queuedLocalStopPredicate : and(inArray(agentRuns.status, [...LEASED_RUN_STATUSES]), lt(agentRuns.leaseExpiresAt, now)),
        error === null ? isNotNull(agentRuns.stopRequestedAt) : isNull(agentRuns.stopRequestedAt)))
      .returning()
    if (!ended) return false
    const event = runFinishedEvent({ ...ended, stopReason: 'device_lost', report: null })
    if (error === DEVICE_STAYED_OFFLINE) event.payload.summary = error
    await recordTerminalEvent(tx, event)
    await runListChanged(tx, run.id)
    await runChanged(tx, run.id)
    return true
  })
  if (ended) await announceEnd(run)
}

/** Same as a completion from the daemon: tokens off, and the Coordinator hears it. A failure lands in 等你. */
async function announceEnd(run: Pick<LeaseRun, 'userId' | 'id'>) {
  await revokeRunTokens(run.id)
  stopRecordingsAfter([run.id])
  await afterRunEnded(run.userId, run.id)
}

/** A queued subscription must not wait forever after its device loses the
 * broker. Read the current report under lock: a stale claim snapshot cannot
 * fail a device that already recovered. A claim, stop or newer assignment wins. */
export async function failQueuedSubscriptionRuntime(
  runId: string,
  deviceId: string,
  userId: string,
  expected: { harness: 'codex' | 'claude_code'; bindingId: string },
  now = new Date(),
): Promise<boolean> {
  const ended = await db.transaction(async tx => {
    const [device] = await tx.select().from(devices).where(and(eq(devices.id, deviceId), eq(devices.ownerId, userId), eq(devices.kind, 'local'), eq(devices.enabled, true), isNull(devices.removedAt))).for('update')
    if (!device) return null
    const info = device.harnesses.find(item => item.harness === expected.harness)
    if (info?.installed && info.toolApproval && info.subscriptionBroker && !info.subscriptionPreflight) return null
    const detail = subscriptionPreflightSchema.safeParse(info?.subscriptionPreflight).data ?? (!info?.installed ? 'cli_missing' : 'adapter_start_failed')
    const error = new CodedError('subscription_local_runtime_unavailable', { detail })
    const summary = messages.RunErrors.subscription_local_runtime_unavailable[detail ?? 'default']
    const report: RunReport = { summary, filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null }
    const [run] = await tx.update(agentRuns).set({ status: 'failed', pauseReason: null, resumeStatus: null, stopReason: 'error', error: error.message,
      report, failureDetails: serverRunFailure(runId, now, error), finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'queued'),
        isNull(agentRuns.startedAt), isNull(agentRuns.sessionId), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt), or(isNull(agentRuns.leaseExpiresAt), lt(agentRuns.leaseExpiresAt, now)),
        sql`EXISTS (SELECT 1 FROM agents a WHERE a.id=${agentRuns.agentId} AND a."userId"=${userId}
          AND coalesce(${agentRuns.agentDefinition}->>'harness',a.harness)=${expected.harness})`,
        // Current snapshots pin their subscription; legacy snapshots are null
        // and the authenticated claim supplied their resolved binding above.
        sql`(${agentRuns.agentDefinition} IS NULL OR (${agentRuns.agentDefinition}->'apiKey' IS NULL
          AND ${agentRuns.agentDefinition}->'subscription'->>'bindingId'=${expected.bindingId}))`))
      .returning()
    if (!run) return null
    await recordTerminalEvent(tx, runFinishedEvent({ ...run, stopReason: 'error', report }))
    await runListChanged(tx, run.id)
    await runChanged(tx, run.id)
    return { run, error }
  })
  if (!ended) return false
  logCodedError(ended.error, { runId, harness: expected.harness })
  await announceEnd(ended.run)
  return true
}

/**
 * A queued run whose device's daemon is too old to claim it ends now, so the Bot
 * says the device needs an update instead of the run waiting for a lease that never comes.
 */
export async function failRunForDaemonUpgrade(runId: string, deviceId: string, userId: string, now = new Date()): Promise<boolean> {
  const ended = await db.transaction(async tx => {
    const [run] = await tx.update(agentRuns)
      .set({ status: 'failed', pauseReason: null, resumeStatus: null, stopReason: 'error', failureDetails: serverRunFailure(runId, now), error: DAEMON_UPGRADE_REQUIRED, finishedAt: now, updatedAt: now })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.userId, userId), eq(agentRuns.status, 'queued'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt)))
      .returning()
    if (!run) return null
    const event = runFinishedEvent({ ...run, stopReason: 'error', report: null })
    await recordTerminalEvent(tx, { ...event, payload: { ...event.payload, daemonUpgradeRequired: true } })
    return run
  })
  if (!ended) return false
  await announceEnd(ended)
  return true
}

/** The run error a too-old daemon leaves (lib/coordinator/context.ts tells the person to update). */
const DAEMON_UPGRADE_REQUIRED = 'Mikka on this device needs an update.'
