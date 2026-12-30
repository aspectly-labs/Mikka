import 'server-only'
import { sql } from 'drizzle-orm'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ActionFailureError } from '@/lib/action-error'
import { db } from '@/lib/db'
import { foremanFlowSubquery, publicForemanFlow } from '@/lib/factory/foreman'
import { requireTaskWorkspace } from '@/lib/task-workspace'
import { foremanModel } from '@/lib/threads/foreman-input'
import type { IssueThreadDetail } from './agents-auth'

type Turn = {
  id: string
  message: string
  response: string | null
  outcome: 'answer' | 'question' | 'execution' | 'failed' | 'cancelled' | null
  at: string
  finishedAt: string | null
}
type Snapshot = {
  title: string | null
  botId: string
  choice: unknown
  failureCode: string | null
  machine: unknown
  model: string
  effort: string | null
  stopping: boolean
  hasWorker: boolean
  turns: Turn[]
  flow: Parameters<typeof publicForemanFlow>[0]
}

type WorkerThread = IssueThreadDetail['thread']
type ForemanThread = Omit<Partial<WorkerThread>, 'detail' | 'latestRunId'> & {
  detail: Omit<Partial<NonNullable<WorkerThread['detail']>>, 'name'> & { name: string | null }
  latestRunId: string | null
  attempts: WorkerThread['attempts']
}

// Eve turns have their own identity, even if a later turn gets a worker.
// Never manufacture a run, a working directory or a PR for an answer.
export async function readFactoryHistory(ownerId: string, workspaceId: string, threadId: string,
  native: () => Promise<IssueThreadDetail>) {
  await requireTaskWorkspace(ownerId, workspaceId)
  const { rows: [record] } = await db.execute<Snapshot>(sql`SELECT t.title, t.bot_id AS "botId",
      latest.failure_code AS "failureCode", latest.settings->'machine' AS machine,
      latest.settings->'foremanModel' AS choice, latest.runtime->>'model' AS model, latest.runtime->>'effort' AS effort,
      latest.stop_requested_at IS NOT NULL AND latest.outcome IS NULL AS stopping,
      EXISTS (SELECT 1 FROM agent_runs r WHERE r.thread_id=t.id) AS "hasWorker",
      ${foremanFlowSubquery(ownerId, sql`t.id`)} AS flow, history.turns
    FROM threads t JOIN bots b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."archivedAt" IS NULL AND b."environmentId"=t.environment_id
    JOIN LATERAL (SELECT * FROM factory_thread_turns f
      WHERE f.thread_id=t.id AND f.owner_id=t.owner_id AND f.bot_id=t.bot_id
        AND f.workspace_id=t.workspace_id AND f.environment_id=t.environment_id
      ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 1) latest ON true
    JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object(
        'id',turns.attempt_id,'message',turns.message,'response',turns.response,'outcome',turns.outcome,
        'at',turns.created_at,'finishedAt',turns.finished_at) ORDER BY turns.created_at,turns.attempt_id) AS turns
      FROM (SELECT * FROM factory_thread_turns f WHERE f.thread_id=t.id AND f.owner_id=t.owner_id
        AND f.workspace_id=t.workspace_id AND f.bot_id=t.bot_id AND f.environment_id=t.environment_id
        ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 100) turns) history ON true
    WHERE t.id=${threadId} AND t.workspace_id=${workspaceId} AND t.owner_id=${ownerId} AND t.kind='work' AND t.archived_at IS NULL`)
  if (!record) return native()
  const last = record.turns.at(-1)
  if (!last) throw new ActionFailureError('runNotFound')
  const worker = record.hasWorker ? await native() : null
  const factoryFlow = publicForemanFlow(record.flow)
  // Steering a live worker and answering its open question address that run.
  // Once a direct run finishes the next request always re-enters triage.
  const workerActive = worker && !factoryFlow && (worker.thread.issueId || worker.thread.question ||
    UNFINISHED_RUN_STATUSES.some(status => status === worker.thread.status))
  const foreman = {
    target: workerActive ? 'worker' as const : 'foreman' as const,
    turnId: last.id, turns: record.turns, machine:record.machine, model: record.model, effort: record.effort,
    choice: foremanModel.nullish().parse(record.choice),
  }
  if (worker && !factoryFlow) return {
    ...worker, foreman,
    thread: { ...worker.thread, prompt: '', replyAvailable: workerActive ? worker.thread.replyAvailable : true,
      detail: { ...worker.thread.detail, name: record.title } },
  }
  if (!factoryFlow) throw new ActionFailureError('threadReplaced')
  const status = !last.outcome ? 'running' : last.outcome === 'failed' ? 'failed'
    : last.outcome === 'cancelled' ? 'stopped' : 'succeeded'
  const thread: ForemanThread = {
    id: threadId, threadId, issueId: null, factoryTaskId: null, factoryFlow, prompt: '',
    latestRunId: worker?.thread.latestRunId ?? null, attempts: worker?.thread.attempts ?? [],
    detail: { name: record.title, botId: record.botId },
    ownedByCurrentUser: true, stopping: record.stopping, status, replyAvailable: !!last.outcome,
    error: last.outcome === 'failed' ? record.failureCode ?? 'coordinatorUnavailable' : null,
  }
  return {
    ...(worker ?? {
      chunks: [], messages: [], chunksAppend: false, chunkCursor: null,
      historyPage: { chain: threadId, count: 0, before: null, latest: null, append: false },
    }),
    foreman, thread,
  }
}
