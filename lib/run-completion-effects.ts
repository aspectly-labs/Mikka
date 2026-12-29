import 'server-only'
import { deploymentSwitch } from '@/lib/deployment-switches'
import type { PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { RunCompleteRequest } from '@mikka/protocol/run'
import { FactoryError } from './factory/contract'
import { armDueTimerSoon } from '@/lib/due-timer'
import { taskActivityChanged } from './factory/activity-live'

type RunIdentity = { id: string; userId: string; botId: string | null }

/** Cancellation and answers lock Factory task before issue/run. Include old
 * attempts and continuations so a late completion never reverses that order. */
export async function lockFactoryCompletionTasks(client: PoolClient, userId: string, runId: string) {
  const { rows } = await client.query(`SELECT t.id FROM factory_tasks t WHERE t."userId"=$2 AND t."issueId" IS NOT NULL AND (
    EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$1)
    OR EXISTS (SELECT 1 FROM factory_questions q WHERE q."taskId"=t.id AND q."userId"=$2
      AND (q."originRunId"=$1 OR q."continuationRunId"=$1))) ORDER BY t.id FOR UPDATE OF t`, [runId, userId])
  return rows.length > 0
}

async function optionalFactoryEffect(client: PoolClient, name: 'completion_question_settle' | 'completion_question_record', effect: () => Promise<unknown>) {
  await client.query(`SAVEPOINT ${name}`)
  try { await effect() }
  catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`)
    if (!(error instanceof FactoryError)) throw error
  } finally { await client.query(`RELEASE SAVEPOINT ${name}`) }
}

/** This must run only for the first completion, before the terminal run write,
 * using the same transaction as its immutable report and publication receipt. */
export async function prepareRunCompletionEffects(client: PoolClient, run: RunIdentity, completion: RunCompleteRequest) {
  let report = completion.report
  if (report?.skillMount || report?.execution || report?.runtime) {
    const { recordCompletionSkillMount } = await import('./self-improvement/skill-mounts')
    const { skillEvaluations } = await import('./self-improvement/server')
    const { issueForUser } = await import('./issue-access')
    report = await recordCompletionSkillMount(client, run.userId, run.id, completion.stopReason, report,
      async (userId, issueId, tx) => Boolean(await issueForUser(userId, issueId, false, drizzle(tx))),
      skillEvaluations.authorizeEvaluation, skillEvaluations.validateExecution)
  }
  return report
}

/** Question state and the terminal run commit together; a rollback must never
 * consume an answer while leaving its run live, or record a premature question. */
export async function settleRunCompletionEffects(client: PoolClient, run: RunIdentity, stopReason: RunCompleteRequest['stopReason'], factoryBound: boolean, report?: RunCompleteRequest['report']) {
  if (!factoryBound) return
  const { factoryQuestions } = await import('./factory/server')
  const questions = deploymentSwitch('factoryRouting') && deploymentSwitch('factoryLifecycle')
    ? (await import('./factory/runtime')).factoryRuntimeForBot(run.botId).questions
    : factoryQuestions
  await optionalFactoryEffect(client, 'completion_question_settle', () => questions.settle(run.userId, run.id, client))
  if (!report?.repositorySelection && (stopReason === 'asked_human' || stopReason === 'blocked')) await optionalFactoryEffect(client, 'completion_question_record', () => questions.record(run.userId, run.id, client))
  // A cancelled task no longer reconciles, but its worker can still finish.
  taskActivityChanged(client, run.id)
}

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }
export type FactoryReconcileFor = (botId: string | null) => (userId: string, runId: string) => Promise<unknown>

const defaultReconcileFor: FactoryReconcileFor = botId => async (userId, runId) => {
  const { factoryRuntimeForBot } = await import('./factory/runtime')
  const result = await factoryRuntimeForBot(botId).reconcile.run(userId, runId)
  // A host-stopped stalled worker can now hand over immediately. The watchdog
  // rechecks the current epoch/receipt and uses the same bounded admission as
  // its independent cron fallback; an old completion cannot start extra work.
  const { pool } = await import('./db')
  await (await import('./factory/watchdog')).sweepFactoryWatchdog(pool, undefined, new Date(), Date.now() + 15_000, { userId, runId })
  return result
}

/** BE-9: like a GitHub check_suite "completed" event, a committed run
 * completion immediately drives the Factory reconciler for the tasks bound to
 * this run, so execute → review no longer waits for a Coordinator turn.
 * Runs after the completion transaction commits (the reconciler takes its own
 * task/issue/run locks). It is idempotent: each transition is keyed by
 * factoryEventId("run-completion", runId), so replays and the product instruction preparation
 * fallback (workflows/coordinator/steps.ts) never advance a task twice.
 * Default-off: returns before any SQL unless both Factory flags are on.
 * Best effort: a failure is logged without payload and left to the fallback. */
export async function reconcileFactoryAfterCompletion(db: Queryable, userId: string, runId: string, reconcileFor: FactoryReconcileFor = defaultReconcileFor) {
  if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) return 0
  let reconciled = 0
  try {
    const { rows } = await db.query(`SELECT DISTINCT t."botId" FROM factory_tasks t WHERE t."userId"=$2 AND t."issueId" IS NOT NULL AND (
      EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=$1)
      OR EXISTS (SELECT 1 FROM factory_questions q WHERE q."taskId"=t.id AND q."userId"=$2
        AND (q."originRunId"=$1 OR q."continuationRunId"=$1)))`, [runId, userId])
    for (const row of rows) {
      await reconcileFor((row.botId as string | null) ?? null)(userId, runId)
      reconciled++
    }
  } catch (error) {
    const code = error instanceof FactoryError ? error.code : (error as { code?: unknown } | null)?.code
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code
    console.warn('factory completion reconcile deferred to Coordinator fallback', {
      runId,
      error: error instanceof Error ? error.constructor.name : typeof error,
      code: typeof code === 'string' ? code : 'unknown',
      causeCode: typeof cause === 'string' ? cause : undefined,
    })
  }
  // The next stage may fail to reconcile after this run has already committed.
  // Record its terminal result independently: product instruction preparation recovers the stage
  // through a different entry point and would not retry this completion hook.
  // The recorder itself enforces owner/task/terminal scope and the replay key.
  try {
    await (await import('./model-routing-outcome')).recordModelRoutingOutcome(db, userId, runId)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    console.warn('model routing completion outcome unavailable', {
      runId,
      error: error instanceof Error ? error.constructor.name : typeof error,
      code: typeof code === 'string' ? code : 'unknown',
    })
  }
  return reconciled
}

/** Only a committed terminal receipt can wake the next owner message. */
export async function wakeThreadDelivery(userId: string, runId: string) {
  const { pool } = await import('./db')
  const { deliverQueuedThreadReply } = await import('./thread-delivery-queue')
  try { await deliverQueuedThreadReply(pool, userId, runId) }
  catch { console.warn('Queued thread reply could not be delivered', { runId }) }
}

/** Shared after-commit hook for every path that ends a run outside the daemon
 * completion transaction (claim rejection, lease loss/retry, stop request).
 * Call after commit. The review lease follows the run even when Factory is off. */
export async function afterRunEnded(userId: string, runId: string, reconcileFor: FactoryReconcileFor = defaultReconcileFor) {
  // An ended run is due for its outcome, and its task machine for parking, now (#1212).
  armDueTimerSoon('run-recovery')
  try {
    const { pool } = await import('./db')
    const { writeTransaction } = await import('./operations/write-transaction')
    const { syncDirectTurn } = await import('./factory/direct-turn-store')
    await writeTransaction(pool, client => syncDirectTurn(client, runId, userId))
  } catch (error) {
    console.warn('Direct turn could not follow the terminal receipt', { runId, error: error instanceof Error ? error.constructor.name : typeof error })
  }
  await wakeThreadDelivery(userId, runId)
  try {
    const { pool } = await import('./db')
    // Normal native completion retains a review lease; stop/lost scope must
    // close it even when Factory is disabled. A failed close stays due.
    try {
      const { reconcileReviewSessions } = await import('./coding-workspace/review-sessions')
      await reconcileReviewSessions(pool, { runIds: [runId] })
    } catch {
      armDueTimerSoon('run-recovery')
      console.warn('Run review close deferred', { code: 'review_close_unacknowledged' })
    }
    if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle')) return 0
    return await reconcileFactoryAfterCompletion(pool, userId, runId, reconcileFor)
  } catch (error) {
    console.warn('factory run-end reconcile deferred to Coordinator fallback', { runId, error: error instanceof Error ? error.constructor.name : typeof error })
    return 0
  }
}
