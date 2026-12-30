import 'server-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from './db/schema'
import type { PoolClient } from 'pg'
import type { TaskDispatchCommand } from './factory/profile-request'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { db, pool } from '@/lib/db'
import { readRunChain } from '@/lib/threads/read'
import { sendOwnedRunMessage } from '@/lib/run-control'
import { continuationNote } from '@/lib/thread-continuation'
import { withTaskDispatchLock } from '@/lib/task-dispatch-lock'
import { threadRunModel, type RunModel } from './computer/run-model'
import { jsonbFlagIsTrueSql } from './primitives/jsonb-predicates'
import { currentTaskThreadRunSql } from './task-thread-run'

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

/** Placement and model belong to the same selected run, even when another thread uses its Agent. */
export type TaskThreadRun = {
  threadId?: string | null
  id: string; status: string; stopRequestedAt: Date | null; agentId: string; deviceRepoId: string | null
  botId: string | null; remoteUrl: string | null; harness: string | null; readOnly: boolean
  runModel: RunModel | null
  allowLocalRecovery?: boolean
  cloud: { workspaceId: string; botId: string } | null
  stopReason: string | null; error: string | null; summary: string | null; lastReply: string | null
}

type Query = Pick<PoolClient, 'query'>
type TaskThreadRow = Omit<TaskThreadRun, 'cloud' | 'runModel'> & {
  cloudWorkspaceId: string | null
  cloudBotId: string | null
  modelDefinition: Parameters<typeof threadRunModel>[0]
}
const dialect = new PgDialect()

const TASK_THREAD_RUN_SELECT = `SELECT r.id,r.status,r."stopRequestedAt",r."agentId",r."deviceRepoId",r."botId",r."stopReason",r.error,
      r.thread_id AS "threadId",r.report->>'summary' AS summary,r."lastReply",d."remoteUrl",
      coalesce(r."agentDefinition"->>'harness',a.harness) AS harness,${jsonbFlagIsTrueSql('r."agentDefinition"', 'readOnly')} AS "readOnly",
      (r."agentDefinition"->>'allowLocalRecovery')='true' AS "allowLocalRecovery",
      jsonb_build_object(
        'model',r."agentDefinition"->'model','subscription',r."agentDefinition"->'subscription',
        'apiKey',r."agentDefinition"->'apiKey','modelDispatch',r."agentDefinition"->'modelDispatch',
        'agentProfile',r."agentDefinition"->'agentProfile','policyCeiling',r."agentDefinition"->'policyCeiling'
      ) AS "modelDefinition",
      b."workspaceId" AS "cloudWorkspaceId",b."botId" AS "cloudBotId"
    FROM agent_runs r JOIN agents a ON a.id=r."agentId"
    LEFT JOIN device_repos d ON d.id=r."deviceRepoId"
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"`

function mapTaskThreadRun(row: TaskThreadRow | undefined): TaskThreadRun | null {
  if (!row) return null
  const { cloudWorkspaceId, cloudBotId, modelDefinition, ...rest } = row
  const cloud = cloudWorkspaceId && cloudBotId ? { workspaceId: cloudWorkspaceId, botId: cloudBotId } : null
  return { ...rest, cloud, runModel: threadRunModel(modelDefinition) }
}

/** Queue adapters return execution coordinates. Read back the committed binding
 * for new and replayed roots, including adapters that return only a run ID. */
export async function admittedThreadId(userId: string, issueId: string, runId: string): Promise<string> {
  const statement = dialect.sqlToQuery(sql`SELECT ${agentRuns.threadId} AS "threadId" FROM ${agentRuns}
    JOIN ${issues} ON ${issues.id}=${agentRuns.issueId} AND ${issues.workspaceId}=${agentRuns.workspaceId}
    WHERE ${agentRuns.id}=${runId} AND ${agentRuns.userId}=${userId} AND ${issues.id}=${issueId}`)
  const { rows: [run] } = await pool.query<{ threadId: string | null }>(statement.sql, statement.params)
  if (!run?.threadId) throw new ActionFailureError('runNotFound')
  return run.threadId
}

/** Only the host's observed primary and its immutable thread binding cross admission. */
export type ThreadReplacement = { runId: string; threadId: string; rootRunId: string }
type ReplacementTarget = { remoteUrl: string | null; primary: ThreadReplacement }

/** The newest run this person started on the task (a group chat's run is not a task thread). */
export async function latestTaskRun(query: Query, userId: string, issueId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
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
 * must carry the new run's id. Admission commits the predecessor with the run;
 * a replay must never rewrite a committed link.
 */
export async function dispatchToTask<R extends { runId: string }, E extends { error: string } = never, M extends { error: string } = never>(userId: string, issueId: string, input: {
  note?: string
  /** Host-bound raw owner turn, never a model-generated dispatch note. */
  sourceEventId?: string
  command?: TaskDispatchCommand
  /** A reply must still target its original run after acquiring the task lock. */
  expectedRunId?: string
  sibling?: { runId: string; relation: 'side' | 'fork' }
  /** A selected model applies only to a newly admitted run. */
  requireContinuation?: boolean
  /** The caller asked for a new thread; it is granted only when `explicit()` says the person asked for it. */
  newThread?: boolean
  /** The dispatch names another place than where the thread ran: moving a thread is a new thread, granted the same way. */
  moves?: (previous: TaskThreadRun) => Promise<boolean>
  explicit?: () => Promise<boolean>
  /** Check the selected thread after receipt replay, before starting a run or sending a message. */
  checkModel?: (previous: TaskThreadRun | null, working: boolean) => Promise<M | undefined>
  start: (previous: TaskThreadRun | null, note: string | undefined, replaces?: ReplacementTarget) => Promise<R | E>
}): Promise<ThreadDispatch<R> | E | M> {
  // An error the caller can act on (no machine, say) queued nothing; it goes back as it is.
  const queued = (result: R | E): result is R => 'runId' in result && typeof result.runId === 'string'
  let pending: string | undefined
  const root = async (replaces?: ReplacementTarget) => {
    const refusal = await input.checkModel?.(null, false)
    if (refusal) return refusal
    const result = await input.start(null, input.note, replaces)
    if (!queued(result)) return result
    const threadId = await admittedThreadId(userId, issueId, result.runId)
    if ('replayed' in result && result.replayed) {
      if ('pending' in result && result.pending) pending = result.runId
      return { thread: 'existing' as const, runId: result.runId, threadId }
    }
    return { ...result, thread: 'new' as const, threadId, ...(replaces ? { replacedThreadId: replaces.primary.threadId } : {}) }
  }
  const current = () => input.sibling
    ? readRelationTaskRun(pool, userId, issueId, input.sibling.runId, input.sibling.relation)
    : latestTaskRun(pool, userId, issueId)
  const replay = async () => {
    if (!input.command) return
    const { factoryDispatchReceipt } = await import('./factory/task-dispatch')
    const prior = await factoryDispatchReceipt(pool, userId, issueId, input.command.botId, input.command)
    if (prior?.pending) pending = prior.runId
    if (prior?.threadId) return { thread: 'existing' as const, runId: prior.runId, threadId: prior.threadId }
  }
  const result = await withTaskDispatchLock(userId, issueId, async () => {
    const prior = await replay()
    if (prior) return prior
    const previous = await current()
    if (input.expectedRunId && previous?.id !== input.expectedRunId) throw new ActionFailureError('threadReplaced')
    if (!previous) return root()
    const threadId = previous.threadId
    if (!threadId) throw new ActionFailureError('threadCannotContinue')
    const explicit = input.explicit
    if (!explicit || !(input.newThread || input.moves)) return follow(previous, threadId)
    // Release the task lock for repository lookup, the owner's decision and
    // placement. Admission takes it again before changing the observed primary.
    return async () => {
      const moves = await input.moves?.(previous)
      const replace = (input.newThread || moves) && await explicit()
      const resolved = await withTaskDispatchLock(userId, issueId, async () => {
        const prior = await replay()
        if (prior) return prior
        const latest = await current()
        if (latest?.id !== previous.id || latest.threadId !== threadId) throw new ActionFailureError('threadReplaced')
        if (!replace) return follow(latest, threadId)
      })
      if (resolved) return resolved
      const chain = await readRunChain(pool, userId, previous.id)
      if (chain?.threadId !== threadId) throw new ActionFailureError('threadCannotContinue')
      return root({ remoteUrl: previous.remoteUrl, primary: { runId: previous.id, threadId, rootRunId: chain.rootRunId } })
    }
  })
  const outcome = typeof result === 'function' ? await result() : result
  if (pending && input.command) await (await import('./run-leases')).startThreadMachine(
    { userId, workspaceId: input.command.workspaceId }, pending, true, 'factoryPending')
  return outcome

  async function follow(previous: TaskThreadRun, threadId: string) {
    const working = UNFINISHED_RUN_STATUSES.some(status => status === previous.status)
    if (working && input.requireContinuation) throw new ActionFailureError('threadCannotContinue')
    const refusal = await input.checkModel?.(previous, working)
    if (refusal) return refusal
    if (working) {
      // Stopping: its next run would race it for the worktree. The person can send again once it has stopped.
      if (previous.stopRequestedAt) throw new ActionFailureError('threadStopping')
      if (!input.note?.trim()) return { thread: 'message' as const, runId: previous.id, threadId, status: 'alreadyWorking' as const }
      await sendOwnedRunMessage(db, userId, { runId: previous.id, text: input.note.trim() })
      if (input.sourceEventId) await (await import('@/lib/factory/request-epoch')).continueActiveFactoryRequest(pool, userId, previous.id, input.note.trim(), input.sourceEventId)
      return { thread: 'message' as const, runId: previous.id, threadId, status: 'messageSent' as const }
    }
    const result = await input.start(previous, continuationNote(input.note, previous))
    if (!queued(result)) return result
    return { ...result, thread: 'continued' as const, threadId, continuesRunId: previous.id }
  }
}

/** Read one owned run's placement/context for non-destructive Fork without touching the Task's primary thread. */
export async function readTaskThreadRun(query: Query, userId: string, runId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$2 AND r."userId"=$1 AND r.kind<>'group_chat' AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, runId])
  return mapTaskThreadRun(run)
}

async function readRelationTaskRun(query: Query, userId: string, issueId: string, runId: string, relation: 'side' | 'fork'): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$3 AND r."userId"=$1 AND r."issueId"=$2 AND r.kind<>'group_chat' AND r."threadRelation"=$4 AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, issueId, runId, relation])
  return mapTaskThreadRun(run)
}
