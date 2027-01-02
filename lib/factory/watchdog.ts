import { withFactoryBackgroundWorkspace, type FactoryWorkspaceBoundary } from './background-workspace'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../db/schema'
import { FACTORY_WATCHDOG_AGE_SQL, FACTORY_WATCHDOG_ELIGIBLE_SQL, FACTORY_WATCHDOG_RECEIPTS_SQL, factoryTaskNotDeletedSql, readFactoryProgress, type FactoryProgress } from '../tenant-data/factory-progress'
import { factoryChanged } from '../live/factory'
import { runControlChanged } from '../device-gateway-notify'
import type { Pool, PoolClient } from 'pg'
import { factoryBinding, FactoryError } from './contract'
import { ActionFailureError } from '../action-error'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import { fenceFactoryRuns } from '../tenant-data/thread-bindings'
import { lockApprovedHandoff, factoryProgressDeadline } from './approved-spec-handoff'
import { factoryEventId } from './event-id'
import { persistFactoryHandoff } from './handoff'
import type { FactoryTask, createFactoryStore } from './store'

const WATCHDOG_MAX_RECOVERIES = 3
const TERMINAL = ['succeeded', 'completed', 'failed', 'stopped', 'cancelled']
type Progress = FactoryProgress & { task: FactoryTask }

/** Lease/heartbeat timestamps are intentionally absent. Tool results,
 * checkpoints, candidates and stage transitions are the persisted progress. */
export function factoryWatchdogDecision(value: Progress, now: Date) {
  // Explicit human control and input waits are owned by their existing paths.
  if (value.runStatus === 'paused' || value.runStatus === 'waiting_input') return 'wait' as const
  if (value.uncertainEffect) return 'external_effect' as const
  if (value.task.status === 'blocked' && value.watchdog?.reasonCode === 'task_stalled' && value.watchdog.requestEpoch === value.task.sourceEventId) {
    if (!value.activeRun && (!value.runStatus || TERMINAL.includes(value.runStatus))) return 'recover_stall' as const
    if (value.watchdog.stoppedAt && now.getTime() - Date.parse(value.watchdog.stoppedAt) >= 5 * 60_000) return 'stop_timeout' as const
    return 'wait' as const
  }
  if (value.runStatus && TERMINAL.includes(value.runStatus) && value.task.status === 'running') return 'reconcile' as const
  if (value.task.status === 'pending' && !value.activeRun && ['execute', 'review'].includes(value.task.stage)) return 'dispatch' as const
  if (['pending', 'running'].includes(value.task.status) && now.getTime() >= factoryProgressDeadline(value.task.stage, value.progressAt)) return 'stalled' as const
  return 'wait' as const
}

type WatchdogAction = ReturnType<typeof factoryWatchdogDecision>
type Runtime = { store: ReturnType<typeof createFactoryStore>; reconcile: { run(userId: string, runId: string): Promise<unknown> } }
type Dispatch = (tx: PoolClient, store: ReturnType<typeof createFactoryStore>, task: FactoryTask, run: Record<string, unknown>) => Promise<(() => Promise<void>) | undefined>
export type WatchdogDependencies = {
  runtime(botId: string | null): Runtime
  dispatch: Dispatch
  wake(userId: string, botId: string | null): Promise<unknown>
  /** Host/test transaction boundary; never accepted from a watchdog request. */
  withWorkspace?: FactoryWorkspaceBoundary
  recoverQuestion?(userId: string, runId: string, now: Date): Promise<{ handled: boolean; launched: boolean }>
}
type WatchdogCounts = { scanned: number; recovered: number; blocked: number; deferred: number; failed: number }
type WatchdogCandidate = { id: string; userId: string; botId: string | null; runId: string; questionPending: boolean }
type WatchdogEffects = {
  wake: boolean
  recovered: boolean
  start?: () => Promise<void>
  reconcileRun?: string | null
  stoppedBeforeStart?: string
}

async function stopWatchdogRuns(tx: PoolClient, task: FactoryTask, queuedRunId?: string, preservedRunId?: string) {
  const { rows } = await fenceFactoryRuns(tx, task, preservedRunId)
  runControlChanged(tx, { runIds: rows.map(run => run.id) })
  await tx.query(`UPDATE run_tokens SET "revokedAt"=COALESCE("revokedAt",now()) WHERE "userId"=$2
    AND "runId" IN(SELECT "runId" FROM factory_attempts WHERE "taskId"=$1) AND "runId" IS DISTINCT FROM $3::uuid`,
  [task.id, task.userId, preservedRunId ?? null])
  // Before allocation there is no worker to acknowledge a stop.
  if (!queuedRunId || !task.workspaceId) return
  const { factoryDispatchDatabase } = await import('./transaction')
  const { stopOwnedRun } = await import('../run-control')
  const stopped = await stopOwnedRun(factoryDispatchDatabase(tx), task.userId, queuedRunId, false,
    { taskId: task.id, workspaceId: task.workspaceId })
  if (stopped) return queuedRunId
}

async function readWatchdogCandidates(pool: Pool, now: Date, completed?: { userId: string; runId: string }) {
  // Completion bypasses timed discovery; keep the existing scheduled SQL's
  // early age/receipt filters and deletion anti-join outside any OR.
  const candidateFilter = completed?.userId == null
    ? sql`t."updatedAt"<${now}::timestamptz-${sql.raw(FACTORY_WATCHDOG_AGE_SQL)}
        AND ${sql.raw(factoryTaskNotDeletedSql)}
        AND NOT EXISTS(SELECT 1 ${sql.raw(FACTORY_WATCHDOG_RECEIPTS_SQL)} AND (e.result->>'nextAt')::timestamptz>${now}::timestamptz)`
    : sql`t."userId"=${completed.userId} AND a."runId"=${completed.runId ?? null}::uuid`
  const { rows } = await drizzle(pool).execute<WatchdogCandidate>(sql`SELECT t.id,t."userId",t."botId",a."runId",
    (t.status='running' AND t.stage='execute' AND live.status='queued' AND live."stopRequestedAt" IS NULL
      AND live."questionContinuation"->>'requireSessionResume'='true'
      AND EXISTS(SELECT 1 FROM factory_questions q WHERE q."taskId"=t.id AND q."continuationRunId"=live.id
        AND q."userId"=t."userId" AND q.status='resuming' AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp()))) AS "questionPending"
    FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId"
    LEFT JOIN ${agentRuns} live ON live.id=a."runId"
    WHERE ${sql.raw(FACTORY_WATCHDOG_ELIGIBLE_SQL)} AND ${candidateFilter}
      ORDER BY t."updatedAt",t.id LIMIT 40`)
  return rows
}

function watchdogBlockReason(action: WatchdogAction, preservedRunId: string | undefined, originalSessionOnly: boolean): string {
  if (action === 'external_effect') return 'An external action has an uncertain receipt. Reconcile it before any replay.'
  if (preservedRunId) return 'The task machine may still hold the workspace. Finish restoring it before resuming.'
  if (action === 'stalled' && originalSessionOnly) return 'The original-session question continuation stalled. Restore its original machine before resuming; its answer must not be replayed elsewhere.'
  if (action === 'stalled') return 'No persisted task progress within the stage window. Check the executor and workspace before resuming.'
  if (action === 'stop_timeout') return 'The old executor has not acknowledged its stop. Restore or disconnect it before another worker can safely resume.'
  return 'Automatic recovery attempts are exhausted. Restore the executor or credential and explicitly resume this task.'
}

async function applyBlockedWatchdogTask(
  tx: PoolClient,
  runtime: Runtime,
  task: FactoryTask,
  eventId: string,
  action: WatchdogAction,
  recoverable: boolean,
  reason: string,
  handoff: { eventId: string; digest: string },
  queuedRunId: string | undefined,
  queue: Awaited<ReturnType<typeof lockApprovedHandoff>> | undefined,
  preservedRunId: string | undefined,
  now: Date,
) {
  const reasonCode = action === 'external_effect' ? 'external_effect_uncertain'
    : preservedRunId ? 'handoff_custody_unconfirmed'
    : recoverable ? 'task_stalled'
    : action === 'stop_timeout' ? 'stop_unacknowledged'
    : 'recovery_exhausted'
  const output = { watchdog: { reasonCode, requestEpoch: task.sourceEventId, handoffDigest: handoff.digest, stoppedAt: now.toISOString() } }
  if (task.status === 'blocked') {
    // A blocker observation changes no acceptance state. Its revision
    // still advances so a concurrent operator cannot resume stale facts.
    await tx.query('UPDATE factory_tasks SET reason=$2,revision=revision+1,"updatedAt"=now() WHERE id=$1', [task.id, reason])
    await tx.query('UPDATE factory_attempts SET reason=$2,output=output || $3::jsonb WHERE id=$1', [task.attemptId, reason, JSON.stringify(output)])
  } else {
    await runtime.store.apply(task.userId, factoryBinding(task), factoryEventId('watchdog-block', eventId), {
      action: 'finish', status: 'blocked', reason, evidence: [], output,
    }, tx)
  }
  const stoppedBeforeStart = await stopWatchdogRuns(tx, task, queue && !preservedRunId ? queuedRunId : undefined, preservedRunId)
  if (!recoverable) {
    await tx.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
      VALUES($1,$2,$3,$4,'run_report',$5,$6) ON CONFLICT("dedupeKey") DO NOTHING`, [randomUUID(), task.userId, task.botId, task.issueId,
      `task-watchdog:${task.id}:${task.sourceEventId}`, JSON.stringify({ source: 'task_watchdog', taskId: task.id, requestEpoch: task.sourceEventId, reason, text: reason,
        handoffEventId: handoff.eventId, handoffDigest: handoff.digest, instruction: 'One actionable blocker; use the existing Decision API to decide whether the owner needs notification. Do not replay uncertain external effects.' })])
  }
  return stoppedBeforeStart
}

async function applyWatchdogDispatch(
  tx: PoolClient,
  host: WatchdogDependencies,
  runtime: Runtime,
  task: FactoryTask,
  eventId: string,
  state: FactoryProgress,
  action: WatchdogAction,
  handoff: { digest: string },
  counts: WatchdogCounts,
  effects: WatchdogEffects,
) {
  const { factoryAuthorizationCheckpoint } = await import('./transaction')
  // A failed provider/credential admission rolls back its partial work,
  // but keeps the attempt counter so cron cannot retry indefinitely.
  const restoreProfileAuthority = factoryAuthorizationCheckpoint(tx)
  await tx.query('SAVEPOINT watchdog_dispatch')
  try {
    let current = task
    if (action === 'recover_stall') {
      await checkFactoryRepairBudget(tx, task)
      current = (await runtime.store.apply(task.userId, factoryBinding(task), factoryEventId('watchdog-retry', eventId), {
        action: 'retry', reason: 'Resume the same target after the stalled executor acknowledged its stop.',
      }, tx)).task
      await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1', [current.attemptId,
        JSON.stringify({ watchdogRecovery: { previousRunId: state.runId, requestEpoch: task.sourceEventId, handoffDigest: handoff.digest } })])
    }
    effects.start = await host.dispatch(tx, runtime.store, current, { id: state.runId })
    effects.recovered = true
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT watchdog_dispatch')
    restoreProfileAuthority()
    if (!(error instanceof FactoryError) && !(error instanceof ActionFailureError)) throw error
    counts.deferred++
  }
  await tx.query('RELEASE SAVEPOINT watchdog_dispatch')
}

async function evaluateWatchdogTask(
  tx: PoolClient,
  host: WatchdogDependencies,
  runtime: Runtime,
  candidate: WatchdogCandidate,
  now: Date,
  completed: { userId: string; runId: string } | undefined,
  counts: WatchdogCounts,
  effects: WatchdogEffects,
) {
  const task = await runtime.store.lockTask(tx, candidate.userId, candidate.id)
  if (!['pending', 'running', 'blocked'].includes(task.status)) return
  const state = await readFactoryProgress(tx, task)
  if (!state) return
  const action = factoryWatchdogDecision({ task, ...state }, now)
  const eventId = factoryEventId('task-watchdog', `${task.attemptId}:${task.sourceEventId}`)
  const { rows: [previous] } = await tx.query('SELECT result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id, eventId])
  if (action === 'wait') {
    // Progressing long tasks must not permanently occupy the first page of
    // the bounded cron scan. Heartbeats still do not advance progressAt.
    await tx.query(`INSERT INTO factory_events("taskId","eventId",request,result) VALUES($1,$2,$3,$4)
      ON CONFLICT("taskId","eventId") DO UPDATE SET result=EXCLUDED.result`, [task.id, eventId,
      JSON.stringify({ kind: 'task_watchdog', requestEpoch: task.sourceEventId, attemptId: task.attemptId }),
      JSON.stringify({ ...previous?.result, action: previous?.result?.action ?? 'wait', observedAt: now.toISOString(), progressAt: state.progressAt,
        nextAt: new Date(now.getTime() + (task.status === 'blocked' ? 60_000 : 5 * 60_000)).toISOString() })])
    return
  }
  const queuedRunId = state.runStatus === 'queued' && state.runId ? state.runId : undefined
  const queue = action === 'stalled' && queuedRunId && task.workspaceId
    ? await lockApprovedHandoff(tx, { userId: task.userId, workspaceId: task.workspaceId }, queuedRunId) : undefined
  if (queue?.retryAt) { counts.deferred++; return }
  if (previous?.result?.nextAt && Date.parse(previous.result.nextAt) > now.getTime()
    && !(completed && (queue?.closed || (action === 'recover_stall' && previous.result.action === 'stalled')))) { counts.deferred++; return }
  const preservedRunId = queue?.restoring ? queuedRunId : undefined
  const tries = action === 'stalled' ? 0 : (previous?.result?.tries ?? 0) + 1
  const { rows: [budget] } = await tx.query(`SELECT COALESCE(sum(COALESCE(${jsonbSafeIntSql('result', 'recoveryTries')},0)),0)::int AS count
    FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='task_watchdog' AND request->>'requestEpoch'=$2`, [task.id, task.sourceEventId])
  const recoveryTries = (previous?.result?.recoveryTries ?? 0) + (action === 'recover_stall' ? 1 : 0)
  const handoff = await persistFactoryHandoff(tx, task)
  const exhausted = tries > WATCHDOG_MAX_RECOVERIES || (action === 'recover_stall' && budget.count >= WATCHDOG_MAX_RECOVERIES)
  const recoverable = action === 'stalled' && !preservedRunId && !state.originalSessionOnly && ['execute', 'review'].includes(task.stage)
  const blocked = action === 'stalled' || action === 'external_effect' || action === 'stop_timeout' || exhausted
  if (blocked) {
    const reason = watchdogBlockReason(action, preservedRunId, state.originalSessionOnly)
    effects.stoppedBeforeStart = await applyBlockedWatchdogTask(tx, runtime, task, eventId, action, recoverable, reason, handoff, queuedRunId, queue, preservedRunId, now)
    effects.wake = !recoverable
    counts.blocked++
  } else if (action === 'reconcile') {
    effects.reconcileRun = state.runId
  } else {
    await applyWatchdogDispatch(tx, host, runtime, task, eventId, state, action, handoff, counts, effects)
  }
  await tx.query(`INSERT INTO factory_events("taskId","eventId",request,result) VALUES($1,$2,$3,$4)
    ON CONFLICT("taskId","eventId") DO UPDATE SET result=EXCLUDED.result`, [task.id, eventId,
    JSON.stringify({ kind: 'task_watchdog', requestEpoch: task.sourceEventId, attemptId: task.attemptId }),
    JSON.stringify({ action, tries, recoveryTries, blocked, handoffDigest: handoff.digest, observedAt: now.toISOString(), progressAt: state.progressAt,
      recoveryLatencyMs: now.getTime() - new Date(state.progressAt).getTime(), nextAt: new Date(now.getTime() + Math.min(15, 2 ** tries) * 60_000).toISOString() })])
  await factoryChanged(tx, task)
}

async function processWatchdogCandidate(
  pool: Pool,
  host: WatchdogDependencies,
  candidate: WatchdogCandidate,
  now: Date,
  completed: { userId: string; runId: string } | undefined,
  counts: WatchdogCounts,
) {
  const runtime = host.runtime(candidate.botId)
  if (candidate.questionPending) {
    // The answer has already committed. Retry only its exact queued child;
    // generic stall recovery must not stop it or create another attempt.
    try {
      const result = host.recoverQuestion
        ? await host.recoverQuestion(candidate.userId, candidate.runId, now)
        : await (await import('./questions/wake')).wakeQueuedQuestionContinuation(pool, candidate.userId, candidate.runId, now)
      if (result.handled) {
        if (result.launched) counts.recovered++
        else counts.deferred++
        return
      }
      // Lost machine/custody/authority is not managed wake work. Leave the
      // existing stall/stop path responsible instead of deferring forever.
    } catch { counts.failed++; return }
  }
  const { withFactoryTransaction } = await import('./transaction')
  const effects: WatchdogEffects = { wake: false, recovered: false }
  try {
    const workspace: FactoryWorkspaceBoundary = host.withWorkspace ?? ((userId, taskId, work) =>
      withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: taskId, botId: candidate.botId }, work))
    await workspace(candidate.userId, candidate.id, () =>
      withFactoryTransaction(pool, tx => evaluateWatchdogTask(tx, host, runtime, candidate, now, completed, counts, effects)),
    )
    if (effects.recovered) counts.recovered++
  } catch (error) {
    effects.start = undefined; effects.wake = false; effects.reconcileRun = undefined; effects.stoppedBeforeStart = undefined
    if (!(error instanceof FactoryError) || !['factoryNotFound', 'factoryStopped', 'factoryStale'].includes(error.code)) counts.failed++
  }
  try {
    if (effects.stoppedBeforeStart) await (await import('../run-completion-effects')).afterRunEnded(candidate.userId, effects.stoppedBeforeStart)
    await effects.start?.()
    if (effects.reconcileRun) { await runtime.reconcile.run(candidate.userId, effects.reconcileRun); counts.recovered++ }
    if (effects.wake) await host.wake(candidate.userId, candidate.botId)
  } catch { counts.failed++ }
}

/** Bounded sweep called by the existing independent run-recovery cron. The
 * durable attempt receipt serializes overlapping sweeps and limits retries.
 * It only reuses host reconciliation/dispatch; semantic replanning remains
 * with the Coordinator's Decisions API. */
export async function sweepFactoryWatchdog(pool: Pool, dependencies?: WatchdogDependencies, now = new Date(), deadline = Date.now() + 20_000, completed?: { userId: string; runId: string }) {
  if (!dependencies) {
    const runtime = await import('./runtime')
    if (!runtime.factoryLifecycleEnabled()) return { scanned: 0, recovered: 0, blocked: 0, deferred: 0, failed: 0 }
    const { automaticFactoryDispatch } = await import('./automatic-dispatch')
    const { wakeCoordinator } = await import('../coordinator/wake')
    dependencies = { runtime: runtime.factoryRuntimeForBot, dispatch: automaticFactoryDispatch(pool), wake: (userId) => wakeCoordinator(userId) }
  }
  const counts: WatchdogCounts = { scanned: 0, recovered: 0, blocked: 0, deferred: 0, failed: 0 }
  const candidates = await readWatchdogCandidates(pool, now, completed)
  for (const candidate of candidates) {
    if (Date.now() >= deadline) { counts.deferred++; continue }
    counts.scanned++
    await processWatchdogCandidate(pool, dependencies, candidate, now, completed, counts)
  }
  return counts
}
