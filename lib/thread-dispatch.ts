import 'server-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, issues } from './db/schema'
import type { PoolClient } from 'pg'
import type { TaskDispatchCommand } from './factory/profile-request'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { pool } from '@/lib/db'
import { withTaskDispatchLock } from '@/lib/task-dispatch-lock'
import { threadRunModel, type RunModel } from './computer/run-model'
import { jsonbFlagIsTrueSql } from './primitives/jsonb-predicates'
import { currentTaskThreadRunSql } from './task-thread-run'

// Repeated dispatch reports the active run. Only the message action can
// deliver input to it. Starting different work requires a separate task.

/** What a dispatch did to the task's thread. */
export type ThreadDispatch<R extends { runId: string }> =
  | (R & { thread: 'new'; threadId: string })
  | { thread: 'existing'; runId: string; threadId: string }
  | { thread: 'working'; runId: string; threadId: string; status: 'alreadyWorking' }
  | (R & { thread: 'continued'; threadId: string; continuesRunId: string })

/** Placement and model belong to the same selected run, even when another thread uses its Agent. */
export type TaskThreadRun = {
  threadId?: string | null
  id: string; status: string; stopRequestedAt: Date | null; agentId: string; deviceId: string | null; deviceRepoId: string | null
  botId: string | null; remoteUrl: string | null; harness: string | null; readOnly: boolean
  runModel: RunModel | null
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

const TASK_THREAD_RUN_SELECT = `SELECT r.id,r.status,r."stopRequestedAt",r."agentId",r."deviceId",r."deviceRepoId",r."botId",r."stopReason",r.error,
      r.thread_id AS "threadId",r.report->>'summary' AS summary,r."lastReply",d."remoteUrl",
      r."agentDefinition"->>'harness' AS harness,${jsonbFlagIsTrueSql('r."agentDefinition"', 'readOnly')} AS "readOnly",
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
async function admittedThreadId(userId: string, issueId: string, runId: string): Promise<string> {
  const statement = dialect.sqlToQuery(sql`SELECT ${agentRuns.threadId} AS "threadId" FROM ${agentRuns}
    JOIN ${issues} ON ${issues.id}=${agentRuns.issueId} AND ${issues.workspaceId}=${agentRuns.workspaceId}
    WHERE ${agentRuns.id}=${runId} AND ${agentRuns.userId}=${userId} AND ${issues.id}=${issueId}`)
  const { rows: [run] } = await pool.query<{ threadId: string | null }>(statement.sql, statement.params)
  if (!run?.threadId) throw new ActionFailureError('runNotFound')
  return run.threadId
}

/** The newest run this person started on the task (a group chat's run is not a task thread). */
export async function latestTaskRun(query: Query, userId: string, issueId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
    WHERE r."userId"=$1 AND r."issueId"=$2 AND ${currentTaskThreadRunSql}
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1`, [userId, issueId])
  return mapTaskThreadRun(run)
}

/** Dispatch an initial task or continue the exact thread that owns it. */
export async function dispatchToTask<R extends { runId: string }, E extends { error: string } = never, M extends { error: string } = never>(userId: string, issueId: string, input: {
  note?: string
  /** MCP learns the Bot from the original thread or its initial Worker assignment. */
  command?: TaskDispatchCommand | ((botId: string) => TaskDispatchCommand)
  /** A reply must still target its original run after acquiring the task lock. */
  expectedRunId?: string
  side?: boolean
  /** Check the recorded Worker after replaying any prior receipt. */
  checkThread?: (previous: TaskThreadRun | null, working: boolean) => Promise<M | undefined>
  start: (previous: TaskThreadRun | null, note: string | undefined) => Promise<R | E>
}): Promise<ThreadDispatch<R> | E | M> {
  // An error the caller can act on (no machine, say) queued nothing; it goes back as it is.
  const queued = (result: R | E): result is R => !('error' in result) && 'runId' in result && typeof result.runId === 'string'
  let command = typeof input.command === 'function' ? undefined : input.command
  let pending: string | undefined
  const root = async () => {
    const refusal = await input.checkThread?.(null, false)
    if (refusal) return refusal
    const result = await input.start(null, input.note)
    if (!queued(result)) return result
    const threadId = await admittedThreadId(userId, issueId, result.runId)
    if ('replayed' in result && result.replayed) {
      if ('pending' in result && result.pending) pending = result.runId
      return { thread: 'existing' as const, runId: result.runId, threadId }
    }
    return { ...result, thread: 'new' as const, threadId }
  }
  const current = () => {
    if (!input.side) return latestTaskRun(pool, userId, issueId)
    if (!input.expectedRunId) throw new ActionFailureError('threadCannotContinue')
    return readSideTaskRun(pool, userId, issueId, input.expectedRunId)
  }
  const replay = async () => {
    if (!command) return
    const { factoryDispatchReceipt } = await import('./factory/task-dispatch')
    const prior = await factoryDispatchReceipt(pool, userId, issueId, command.botId, command)
    if (prior?.pending) pending = prior.runId
    if (prior?.threadId) return { thread: 'existing' as const, runId: prior.runId, threadId: prior.threadId }
  }
  const result = await withTaskDispatchLock(userId, issueId, async () => {
    const bound = typeof input.command === 'function' ? await current() : undefined
    if (bound?.botId && typeof input.command === 'function') command = input.command(bound.botId)
    const prior = await replay()
    if (prior) return prior
    const previous = bound === undefined ? await current() : bound
    if (input.expectedRunId && previous?.id !== input.expectedRunId) throw new ActionFailureError('threadReplaced')
    if (!previous) return root()
    const threadId = previous.threadId
    if (!threadId) throw new ActionFailureError('threadCannotContinue')
    return follow(previous, threadId)
  })
  if (pending && command) await (await import('./run-leases')).startThreadMachine(
    { userId, workspaceId: command.workspaceId }, pending, true, 'factoryPending')
  return result

  async function follow(previous: TaskThreadRun, threadId: string) {
    const working = UNFINISHED_RUN_STATUSES.some(status => status === previous.status)
    if (working && input.expectedRunId) throw new ActionFailureError('threadCannotContinue')
    const refusal = await input.checkThread?.(previous, working)
    if (refusal) return refusal
    if (working) {
      // Stopping: its next run would race it for the worktree. The person can send again once it has stopped.
      if (previous.stopRequestedAt) throw new ActionFailureError('threadStopping')
      return { thread: 'working' as const, runId: previous.id, threadId, status: 'alreadyWorking' as const }
    }
    const result = await input.start(previous, input.note?.trim() ? input.note : undefined)
    if (!queued(result)) return result
    return { ...result, thread: 'continued' as const, threadId, continuesRunId: previous.id }
  }
}

/** Read one owned attempt for the repository Worker. */
export async function readTaskThreadRun(query: Query, userId: string, runId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$2 AND r."userId"=$1 AND r.kind<>'group_chat' AND r."threadRelation" IS DISTINCT FROM 'fork' AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, runId])
  return mapTaskThreadRun(run)
}

async function readSideTaskRun(query: Query, userId: string, issueId: string, runId: string): Promise<TaskThreadRun | null> {
  const { rows: [run] } = await query.query<TaskThreadRow>(`${TASK_THREAD_RUN_SELECT}
    WHERE r.id=$3 AND r."userId"=$1 AND r."issueId"=$2 AND r.kind<>'group_chat' AND r."threadRelation"='side' AND r."deletedAt" IS NULL
    LIMIT 1`, [userId, issueId, runId])
  return mapTaskThreadRun(run)
}
