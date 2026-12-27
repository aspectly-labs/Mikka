import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { sweepExpiredRunLeases } from '@/lib/run-leases'
import { reconcileCloudMachines } from '@/lib/computer/reconcile'
import { pool } from '@/lib/db'
import { judgePendingOutcomes } from '@/lib/run-outcome-judge'
import { reconcileDueThreadMachines } from '@/lib/cloud-computer/thread-lifecycle-due'
import { retrySandboxKills } from '@/lib/cloud-computer/workspace-teardown'
import { resumePendingGroupTurns } from '@/lib/group-conversations-route'
import type { RunRecoverySweep } from '@/lib/run-recovery-due'
import { eveEventSubscriptionsEnabled } from './eve/subscription-release'

/**
 * A sweep that throws must not stop the others, but it must not vanish either:
 * the cron response reports `null` for a skipped sweep, so without a log a
 * sweep that fails every pass is indistinguishable from one that found nothing.
 * Log the code and cause names only, never the raw driver error.
 */
function swept<T>(name: string, work: Promise<T>, failures: string[]): Promise<T | null> {
  return work.catch(error => {
    failures.push(name)
    logCodedError(new CodedError('run_recovery_sweep_failed', { cause: error }), { sweep: name })
    return null
  })
}

export class RunRecoveryDegradedError extends Error {
  readonly code = 'runRecoveryDegraded'
  constructor(readonly sweeps: readonly string[]) {
    super(`run recovery degraded: ${sweeps.join(',')}`)
    this.name = 'RunRecoveryDegradedError'
  }
}

/**
 * Everything run recovery does, for the run-recovery due timer (lib/due-timer.ts)
 * at its due time and for the slow reconciliation sweep (app/api/cron/run-recovery).
 * `groupTurns` runs the group-turn sweep: after the response in a request, inline
 * in a Workflow step (which has no request to run after). `only` limits the pass
 * to the sweeps whose work is due (lib/run-recovery-due.ts, #1371); a skipped
 * sweep reports null.
 */
export async function recoverRuns(groupTurns: (work: () => Promise<unknown>) => unknown, only?: ReadonlySet<RunRecoverySweep>) {
  const runs = (sweep: RunRecoverySweep) => !only || only.has(sweep)
  const failures: string[] = []
  // Backstop for a lost `disconnected` report, in the cron sweep only (no `only`):
  // its existing cadence, no poll of its own. Ended leases are reclaimed just below.
  const sessions = only ? null : await (await import('./device-session')).closeLostDeviceSessions().catch(error => {
    failures.push('sessions')
    logCodedError(new CodedError('run_recovery_sweep_failed', { cause: error }), { sweep: 'sessions' })
    return null
  })
  const leases = runs('leases') ? await swept('leases', sweepExpiredRunLeases(), failures) : null
  // Bot computers whose sandbox E2B no longer has stop claiming to run.
  const machines = runs('machines') ? await swept('machines', reconcileCloudMachines(pool), failures) : null
  // Ended runs never judged (any end path, and the last week before outcomes existed) get their outcome (R-52).
  const reviewSessions = runs('reviewSessions') ? await swept('reviewSessions', (await import('./coding-workspace/review-sessions')).expireReviewSessions(pool), failures) : null
  const outcomes = runs('outcomes') ? await swept('outcomes', judgePendingOutcomes(), failures) : null
  // The same durable owner follows create/resume, pause retries and retention,
  // including running machines whose individual Workflow ended or disappeared.
  const taskMachines = runs('taskMachines') ? await swept('taskMachines', reconcileDueThreadMachines(pool), failures) : null
  if (!only) await swept('taskWorkspaceArchives', (async () => {
    const { portableTaskArchiveEnabled } = await import('@/lib/cloud-computer/e2b-task-workspace-archive')
    if (!portableTaskArchiveEnabled()) return
    const { pruneTaskWorkspaceArchives } = await import('@/lib/cloud-computer/task-workspace-archive-store')
    const signal = AbortSignal.timeout(15_000)
    for (let index = 0; index < 10 && await pruneTaskWorkspaceArchives(pool, signal); index++) { /* bounded cleanup */ }
  })(), failures)
  // Sandboxes of deleted workspaces whose kill did not go through are killed again.
  const sandboxKills = runs('sandboxKills') ? await swept('sandboxKills', retrySandboxKills(pool), failures) : null
  // In the slow sweep: verified superseded thread sandboxes enter kill custody; unknown leftovers and stuck kills are reported.
  if (!only) await swept('orphanSandboxes', (async () => {
    const { reportOrphanSandboxes } = await import('@/lib/cloud-computer/orphan-sandboxes')
    await reportOrphanSandboxes(pool)
  })(), failures)
  if (runs('pullMerges')) await swept('pullMerges', (await import('./thread-pull-recovery')).recoverThreadPullMerges(pool), failures)
  if (runs('standaloneReplies')) await swept('standaloneReplies', (await import('./thread-delivery-queue')).recoverStandaloneReplies(pool), failures)
  if (runs('threadEvents') && eveEventSubscriptionsEnabled()) {
    await swept('threadEvents', (await import('./thread-delivery-queue')).recoverGitHubThreadEvents(pool), failures)
  }
  // Durable task progress, independent of a device session or an open client.
  const tasks = runs('tasks') ? await swept('tasks', (await import('@/lib/factory/watchdog')).sweepFactoryWatchdog(pool), failures) : null
  // Group turns left queued when their request ended: they no longer wait for someone to read the group.
  const started = Date.now()
  if (runs('groupTurns')) await groupTurns(() => resumePendingGroupTurns(started + 220000).catch(() => console.error('Group turn sweep failed')))
  const counts = { ...(leases ?? { owners: 0, failed: 0 }), sessions, machines, outcomes, reviewSessions, taskMachines, sandboxKills, tasks }
  return failures.length ? { ...counts, failedSweeps: failures } : counts
}
