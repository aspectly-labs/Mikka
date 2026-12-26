import 'server-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from './db/schema'
import { runListChanged } from './live/lists'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { db, pool } from '@/lib/db'
import { readRunChain } from '@/lib/threads/read'
import { sendOwnedRunMessage } from '@/lib/run-control'
import { continuationNote } from '@/lib/thread-continuation'
import { withTaskDispatchLock } from '@/lib/task-dispatch-lock'
import { jsonbFlagIsTrueSql } from './primitives/jsonb-predicates'
import { currentTaskThreadRunSql } from './task-thread-run'
export { continuationNote } from '@/lib/thread-continuation'

// Ordinary dispatch follows the person's primary thread. Explicit forks and
// side threads on the same task keep independent execution histories.
//   - The thread is still working: the note goes in as a message (the agent
//     reads it on its next poll).
//   - The thread ended (done, failed, stopped): it runs again as the next run
//     of the same thread ("continuesRunId"). On the same device in the same
//     worktree the agent's session is resumed with only the note; elsewhere
//     the new session gets the full brief with the thread's earlier outcome.
//   - Only when the person explicitly asked for a new thread, in their own
//     words as judged by the Decision API, does a new thread start; the old
//     one is stopped and marked replaced ("threadReplacedBy" on its root).
// Factory attempts and the server's own recovery runs (lost machine, used-up
// quota) are continuations already and do not come through here.

/** What a dispatch did to the task's thread. */
export type ThreadDispatch<R extends { runId: string }> =
  | (R & { thread: 'new'; threadId: string; replacedThreadId?: string })
  | { thread: 'existing'; runId: string; threadId: string }
  | { thread: 'message'; runId: string; threadId: string; status: 'messageSent' | 'alreadyWorking' }
  | (R & { thread: 'continued'; threadId: string; continuesRunId: string })

/** The latest run of the person's thread on the task, with where it ran. */
export type TaskThreadRun = {
  threadId?: string | null
  id: string; status: string; stopRequestedAt: Date | null; agentId: string; deviceRepoId: string | null
  botId: string | null; remoteUrl: string | null; harness: string | null; readOnly: boolean
  allowLocalRecovery?: boolean
  cloud: { workspaceId: string; botId: string } | null
  stopReason: string | null; error: string | null; summary: string | null; lastReply: string | null
}

type Query = Pick<PoolClient, 'query'>
const dialect = new PgDialect()

const TASK_THREAD_RUN_SELECT = `SELECT r.id,r.status,r."stopRequestedAt",r."agentId",r."deviceRepoId",r."botId",r."stopReason",r.error,
      r.thread_id AS "threadId",r.report->>'summary' AS summary,r."lastReply",d."remoteUrl",
      coalesce(r."agentDefinition"->>'harness',a.harness) AS harness,${jsonbFlagIsTrueSql('r."agentDefinition"', 'readOnly')} AS "readOnly",
      (r."agentDefinition"->>'allowLocalRecovery')='true' AS "allowLocalRecovery",
      b."workspaceId" AS "cloudWorkspaceId",b."botId" AS "cloudBotId"
    FROM agent_runs r JOIN agents a ON a.id=r."agentId"
    LEFT JOIN device_repos d ON d.id=r."deviceRepoId"
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"`

function mapTaskThreadRun(row: Record<string, unknown> | undefined): TaskThreadRun | null {
  if (!row) return null
  const { cloudWorkspaceId, cloudBotId, ...rest } = row
  return { ...rest, cloud: cloudWorkspaceId && cloudBotId ? { workspaceId: cloudWorkspaceId, botId: cloudBotId } : null } as TaskThreadRun
}

/** Queue adapters return execution coordinates. Read back the committed binding
 * for new and replayed roots, including adapters that return only a run ID. */
export async function admittedThreadId(userId: string, issueId: string, runId: string): Promise<string> {
  const statement = dialect.sqlToQuery(sql`SELECT ${agentRuns.threadId} AS "threadId" FROM ${agentRuns}
    JOIN ${issues} ON ${issues.id}=${agentRuns.issueId} AND ${issues.workspaceId}=${agentRuns.workspaceId}
    WHERE ${agentRuns.id}=${runId} AND ${agentRuns.userId}=${userId} AND ${issues.id}=${issueId}`)
  const { rows: [run] } = await pool.query<{ threadId: string | null }>(statement.sql, statement.params)
  // Legacy roots remain addressable until the #4066 backfill completes.
  return run?.threadId ?? runId
}

/** The newest run this person started on the task (a group chat's run is not a task thread). */
export async function latestTaskRun(query: Query, userId: string, issueId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query(`${TASK_THREAD_RUN_SELECT}
    WHERE r."userId"=$1 AND r."issueId"=$2 AND ${currentTaskThreadRunSql}
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1`, [userId, issueId])
  return mapTaskThreadRun(run)
}

/**
 * Whether the person asked, in their own words, for a new session or thread
 * instead of the task's existing one (a different agent, starting over).
 * Judged by the Decision API from their message; anything else, an
 * unavailable judgment included, keeps the existing thread.
 */
export async function explicitNewThread(userId: string, botId: string | null, sourceEventId: string | undefined): Promise<boolean> {
  if (!sourceEventId) return false
  const { rows: [event] } = await pool.query(`SELECT payload->>'text' AS text FROM coordinator_events WHERE id=$1 AND "userId"=$2 AND kind='user_message' AND "botId" IS NOT DISTINCT FROM $3::uuid`, [sourceEventId, userId, botId])
  const text = typeof event?.text === 'string' ? event.text.trim() : ''
  if (!text) return false
  const [{ hostedBillingScope }, { executionWorkspace }, { invokeDecision }, { decideNewThread }] = await Promise.all([
    import('@/lib/abuse/context'), import('@/lib/execution-settings'), import('@/lib/coordinator/decide'), import('@/lib/thread-switch')])
  const workspaceId = await executionWorkspace(userId, botId).catch(() => null)
  if (!workspaceId) return false
  return hostedBillingScope.run({ workspaceId, ownerId: userId }, () => decideNewThread(text, invokeDecision))
}

/**
 * The one way a dispatch reaches a task. `start` queues a run the usual way
 * (a new thread, or the thread's next run when `previous` is set); its result
 * must carry the new run's id.
 */
export async function dispatchToTask<R extends { runId: string }, E extends { error: string } = never>(userId: string, issueId: string, input: {
  note?: string
  /** Host-bound raw owner turn, never a model-generated dispatch note. */
  sourceEventId?: string
  /** A host receipt bound this exact Task to the explicit creation command. */
  creation?: { eventId: string; botId: string; workspaceId: string }
  /** A browser submission already bound its original target before taking the task lock. */
  expectedRunId?: string
  /** Explicit continuation of a finished side thread (kept separate from the primary task thread). */
  sideRunId?: string
  /** Explicit continuation of a finished forked thread (kept separate from the primary task thread). */
  forkRunId?: string
  /** A selected model applies only to a newly admitted run. */
  requireContinuation?: boolean
  /** The caller asked for a new thread; it is granted only when `explicit()` says the person asked for it. */
  newThread?: boolean
  /** The dispatch names another place than where the thread ran: moving a thread is a new thread, granted the same way. */
  moves?: (previous: TaskThreadRun) => Promise<boolean>
  explicit?: () => Promise<boolean>
  /** `replaces`: the thread a new thread replaces, so it can keep that thread's repository when none is named. */
  start: (previous: TaskThreadRun | null, note: string | undefined, replaces?: TaskThreadRun) => Promise<R | E>
}): Promise<ThreadDispatch<R> | E> {
  // An error the caller can act on (no machine, say) queued nothing; it goes back as it is.
  const queued = (result: R | E): result is R => 'runId' in result && typeof result.runId === 'string'
  return withTaskDispatchLock(userId, issueId, async () => {
    if (input.creation) {
      const { eventId, botId, workspaceId } = input.creation
      // The Factory event and its physical Run commit together. Replaying the
      // human turn after completion must not start a continuation or send a note.
      const replay = dialect.sqlToQuery(sql`SELECT r.id, r.thread_id AS "threadId" FROM factory_tasks t
        JOIN factory_events e ON e."taskId"=t.id AND e.request->>'sourceEventId'=${eventId}
        JOIN ${agentRuns} r ON r.id::text=e.result->>'runId' AND r."userId"=t."userId"
          AND r."issueId"=t."issueId" AND r."workspaceId"=t."workspaceId"
        WHERE t."userId"=${userId} AND t."issueId"=${issueId} AND t."botId"=${botId} AND t."workspaceId"=${workspaceId}
        ORDER BY r."createdAt",r.id LIMIT 1`)
      const prior = await pool.query<{ id: string; threadId: string | null }>(replay.sql, replay.params)
      if (prior.rows[0]) {
        const runId = prior.rows[0].id
        if (prior.rows[0].threadId) return { thread: 'existing' as const, runId, threadId: prior.rows[0].threadId }
        const chain = await readRunChain(pool, userId, runId)
        return { thread: 'existing' as const, runId, threadId: chain?.rootRunId ?? runId }
      }
    }
    const previous = input.sideRunId
      ? await readRelationTaskRun(pool, userId, issueId, input.sideRunId, 'side')
      : input.forkRunId
        ? await readRelationTaskRun(pool, userId, issueId, input.forkRunId, 'fork')
        : await latestTaskRun(pool, userId, issueId)
    if (input.expectedRunId && previous?.id !== input.expectedRunId) throw new ActionFailureError('threadReplaced')
    if (!previous) {
      const result = await input.start(null, input.note)
      return queued(result) ? { ...result, thread: 'new' as const, threadId: await admittedThreadId(userId, issueId, result.runId) } : result
    }
    const chain = previous.threadId ? null : await readRunChain(pool, userId, previous.id)
    const threadId = previous.threadId ?? chain?.rootRunId ?? previous.id
    const working = UNFINISHED_RUN_STATUSES.some(status => status === previous.status)
    // A move is judged even when the caller asked for a new thread: the person naming the other place is what grants it.
    const moves = await input.moves?.(previous) ?? false
    const wantsNew = input.newThread || moves
    if (wantsNew && await (input.explicit?.() ?? Promise.resolve(false))) {
      // The old thread stops; one thread works on a task at a time.
      if (working) {
        if (input.requireContinuation) throw new ActionFailureError('threadCannotContinue')
        // A previous epoch may already have requested this stop. Queued runs
        // still need the canonical stop to finish; a flag alone is not an ack.
        try { await (await import('@/lib/agent-runs')).requestRunStop(userId, previous.id) }
        catch (error) { if (!(error instanceof ActionFailureError && error.code === 'runChainEnded')) throw error }
      }
      const result = await input.start(null, input.note, previous)
      if (!queued(result)) return result
      const rootRunId = (chain ?? await readRunChain(pool, userId, previous.id))?.rootRunId ?? previous.id
      const replaced = await db.execute((await import('drizzle-orm')).sql`UPDATE agent_runs SET "threadReplacedBy"=${result.runId}::uuid,"updatedAt"=now() WHERE id=${rootRunId}::uuid AND "userId"=${userId} RETURNING id`)
      if (replaced.rowCount) { await runListChanged(db, rootRunId); await runChanged(db, rootRunId) }
      return { ...result, thread: 'new' as const, threadId: await admittedThreadId(userId, issueId, result.runId), replacedThreadId: threadId }
    }
    if (working) {
      if (input.requireContinuation) throw new ActionFailureError('threadCannotContinue')
      // Stopping: its next run would race it for the worktree. The person can send again once it has stopped.
      if (previous.stopRequestedAt) throw new ActionFailureError('threadStopping')
      if (!input.note?.trim()) return { thread: 'message' as const, runId: previous.id, threadId, status: 'alreadyWorking' as const }
      await sendOwnedRunMessage(db, userId, { runId: previous.id, text: input.note.trim() })
      if (input.sourceEventId) await (await import('@/lib/factory/request-epoch')).continueActiveFactoryRequest(pool, userId, previous.id, input.note.trim(), input.sourceEventId)
      return { thread: 'message' as const, runId: previous.id, threadId, status: 'messageSent' as const }
    }
    const result = await input.start(previous, continuationNote(input.note, previous))
    if (!queued(result)) return result
    const independentRelation = input.sideRunId ? 'side' : input.forkRunId ? 'fork' : null
    const continued = independentRelation
      ? await db.execute((await import('drizzle-orm')).sql`UPDATE agent_runs SET "continuesRunId"=${previous.id}::uuid,"threadRelation"=${independentRelation},"updatedAt"=now() WHERE id=${result.runId}::uuid AND "userId"=${userId} AND id<>${previous.id}::uuid RETURNING id`)
      : await db.execute((await import('drizzle-orm')).sql`UPDATE agent_runs SET "continuesRunId"=${previous.id}::uuid,"updatedAt"=now() WHERE id=${result.runId}::uuid AND "userId"=${userId} AND id<>${previous.id}::uuid RETURNING id`)
    if (continued.rowCount) { await runListChanged(db, result.runId); await runChanged(db, result.runId) }
    return { ...result, thread: 'continued' as const, threadId, continuesRunId: previous.id }
  })
}

/** Read one owned run's placement/context for non-destructive Fork without touching the Task's primary thread. */
export async function readTaskThreadRun(query: Query, userId: string, runId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$2 AND r."userId"=$1 AND r.kind<>'group_chat' AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, runId])
  return mapTaskThreadRun(run)
}

async function readRelationTaskRun(query: Query, userId: string, issueId: string, runId: string, relation: 'side' | 'fork'): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$3 AND r."userId"=$1 AND r."issueId"=$2 AND r.kind<>'group_chat' AND r."threadRelation"=$4 AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, issueId, runId, relation])
  return mapTaskThreadRun(run)
}

import { runChanged } from './live/panels'
