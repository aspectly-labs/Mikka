import 'server-only'
import { sql } from 'drizzle-orm'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { threadExecutionScope } from '@/lib/tenant-data/work-thread-state'
import { threadParentVisible } from '@/lib/tenant-data/thread-bindings'
import { firstWorkerAnchor } from '@/lib/tenant-data/foreman-work'
import { foremanFlowSubquery, publicForemanFlow } from '@/lib/factory/foreman'
import { historyModelLabel } from '@/lib/history-model'
import { jsonbPath } from '@/lib/primitives/jsonb-predicates'
import { threadRepositories } from '@/lib/project-resources/contracts'
import { requireTaskWorkspace } from '@/lib/task-workspace'
import { displayedForemanModel } from '@/lib/threads/foreman-model'
import { projectForemanStreamChunks, projectSettledForemanCards } from '@/lib/threads/foreman-stream'
import type { HistoryChunk } from '@/lib/thread-history-read'
import type { HostedRuntimeSnapshot } from '@/lib/hosted-model-selection'
import type { IssueThreadDetail } from './agents-auth'

type Turn = {
  id: string
  message: string
  response: string | null
  modelLabel?: string
  childThreadId?: string
  outcome: 'answer' | 'question' | 'execution' | 'failed' | 'cancelled' | null
  at: string
  finishedAt: string | null
}
type StoredTurn = Omit<Turn, 'modelLabel' | 'childThreadId'> & { model: unknown; childThreadId: string | null; cards?: unknown }
const pageSize = 100
const MAX_DETAIL_EVENTS = 500

// A copied message, a shared issue or a similar title cannot establish a
// child. Match the delegated attempt and its visible worker in this Bot.
function childThreadId(ownerId:string,workspaceId:string) {
  return sql`(SELECT child.id FROM ${agentRuns} r
  JOIN threads child ON child.id=r.thread_id AND child.owner_id=r."userId"
    AND child.workspace_id=r."workspaceId" AND child.bot_id=r."botId" AND child.issue_id=r."issueId"
    AND child.environment_id=turns.environment_id AND child.kind='work' AND child.archived_at IS NULL
  JOIN factory_thread_turns copy ON copy.thread_id=child.id AND copy.owner_id=child.owner_id
    AND copy.workspace_id=child.workspace_id AND copy.bot_id=child.bot_id AND copy.environment_id=child.environment_id
    AND copy.worker_run_id=r.id AND copy.outcome='execution' AND copy.request_hash=turns.request_hash
  JOIN factory_attempts a ON a.id=copy.attempt_id AND a.output->>'delegatedBy'=turns.attempt_id::text
  WHERE turns.outcome='execution' AND r.id=turns.worker_run_id AND r.thread_id<>turns.thread_id
    AND r."userId"=turns.owner_id AND r."workspaceId"=turns.workspace_id AND r."botId"=turns.bot_id
    AND ${threadParentVisible(ownerId,workspaceId,sql`child.issue_id`)}
    AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL)`
}

// Compare at database precision and use the attempt as a tie breaker. The
// cursor is always an authorized turn from the requested thread.
function turnHistory(ownerId:string,workspaceId:string,older: boolean) {
  return sql`JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object(
        'id',turns.attempt_id,'message',turns.message,'response',turns.response,'outcome',turns.outcome,
        'model',${jsonbPath(sql`turns.runtime`, 'model')},'childThreadId',${childThreadId(ownerId,workspaceId)},
        'cards',CASE WHEN turns.outcome IN ('answer','question') THEN turns.foreman_cards END,
        'at',turns.created_at,'finishedAt',turns.finished_at) ORDER BY turns.created_at,turns.attempt_id) AS turns
      FROM (SELECT f.*, a.output->'foremanCards' AS foreman_cards
        FROM factory_thread_turns f LEFT JOIN factory_attempts a ON a.id=f.attempt_id
        WHERE f.thread_id=t.id AND f.owner_id=t.owner_id
          AND f.workspace_id=t.workspace_id AND f.bot_id=t.bot_id AND f.environment_id=t.environment_id
          ${older ? sql`AND (f.created_at,f.attempt_id)<(anchor.created_at,anchor.attempt_id)` : sql``}
        ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT ${pageSize+1}) turns) history ON true`
}

function pageOf(turns: StoredTurn[]) {
  const page = turns.slice(-pageSize).map(({ model, childThreadId, cards: _cards, ...turn }): Turn => {
    if (childThreadId) return { ...turn, childThreadId }
    const modelLabel = turn.outcome === 'answer' || turn.outcome === 'question' ? historyModelLabel(model) : undefined
    return modelLabel ? { ...turn, modelLabel } : turn
  })
  return { turns: page, before: turns.length > pageSize ? page[0].id : null }
}

type Reader = Awaited<ReturnType<typeof import('./agents-auth').getWorkspaceReader>>
export async function readEarlierTurns(reader: Reader, workspaceId: string, threadId: string, turnId: string) {
  await requireTaskWorkspace(reader, workspaceId)
  const { rows: [record] } = await db.execute<{turns: StoredTurn[] | null}>(sql`
    SELECT history.turns FROM threads t
    JOIN bots b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."archivedAt" IS NULL AND b."environmentId"=t.environment_id
    JOIN factory_thread_turns anchor ON anchor.thread_id=t.id AND anchor.owner_id=t.owner_id
      AND anchor.bot_id=t.bot_id AND anchor.workspace_id=t.workspace_id AND anchor.environment_id=t.environment_id
      AND anchor.attempt_id=${turnId}
    ${turnHistory(reader.id,workspaceId,true)}
    WHERE t.id=${threadId} AND t.workspace_id=${workspaceId} AND t.owner_id=${reader.id}
      AND t.kind='work' AND t.archived_at IS NULL AND ${threadParentVisible(reader.id,workspaceId,sql`t.issue_id`)}`)
  if (!record) throw new ActionFailureError('runNotFound')
  return { threadId, ...pageOf(record.turns ?? []) }
}

type Snapshot = {
  title: string | null
  botId: string
  choice: unknown
  failureCode: string | null
  runtime: HostedRuntimeSnapshot
  executionDeviceId: string | null
  repositories: unknown
  repositoryKey: string | null
  stopping: boolean
  hasWorker: boolean
  workerFirst: boolean
  activeStream: unknown
  turns: StoredTurn[]
  flow: Parameters<typeof publicForemanFlow>[0]
}

function extractForemanRepositoryKeys(repositories: unknown, repositoryKey: string | null): string[] | undefined {
  const parsed = threadRepositories.safeParse(repositories)
  if (parsed.success && parsed.data.length) return [...new Set(parsed.data.map(repo => repo.key))]
  return repositoryKey ? [repositoryKey] : undefined
}

type WorkerThread = IssueThreadDetail['thread']
type ForemanThread = Omit<Partial<WorkerThread>, 'detail' | 'latestRunId'> & {
  detail: Omit<Partial<NonNullable<WorkerThread['detail']>>, 'name'> & { name: string | null }
  latestRunId: string | null
  attempts: WorkerThread['attempts']
}

function collectForemanChunks(turns: readonly StoredTurn[], activeStream: unknown): HistoryChunk[] {
  const chunks: HistoryChunk[] = []
  for (const turn of turns.slice(-pageSize)) {
    if (turn.outcome === 'answer' || turn.outcome === 'question') {
      chunks.push(...projectSettledForemanCards(turn.id, turn.finishedAt, turn.cards, turn.outcome))
    }
  }
  const latest = turns.at(-1)
  if (latest && !latest.outcome) {
    chunks.push(...projectForemanStreamChunks(latest.id, latest.at, activeStream))
  }
  return chunks
}

function mergeForemanChunks(
  worker: IssueThreadDetail | null,
  threadId: string,
  foremanChunks: readonly HistoryChunk[],
) {
  if (!worker) {
    const chunks = foremanChunks.slice(-MAX_DETAIL_EVENTS)
    return {
      chunks,
      messages: [],
      chunksAppend: false,
      chunkCursor: null,
      historyPage: { chain: threadId, count: chunks.length, before: null, latest: null, append: false },
    }
  }
  if (!foremanChunks.length) return worker
  const maxWorkerChunks = Math.max(0, MAX_DETAIL_EVENTS - worker.messages.length - foremanChunks.length)
  const baseChunks = worker.chunks.length > maxWorkerChunks ? worker.chunks.slice(-maxWorkerChunks) : worker.chunks
  const chunks = [...baseChunks, ...foremanChunks]
  return {
    ...worker,
    chunks,
    chunksAppend: false,
    historyPage: worker.historyPage
      ? { ...worker.historyPage, count: chunks.length + worker.messages.length, append: false }
      : { chain: threadId, count: chunks.length + worker.messages.length, before: null, latest: null, append: false },
  }
}

// Eve turns have their own identity, even if a later turn gets a worker.
// Never manufacture a run, a working directory or a PR for an answer.
export async function readFactoryHistory(reader: Reader, workspaceId: string, threadId: string,
  native: () => Promise<IssueThreadDetail>, fullNative: () => Promise<IssueThreadDetail> = native) {
  await requireTaskWorkspace(reader, workspaceId)
  const ownerId = reader.id
  const { rows: [record] } = await db.execute<Snapshot>(sql`SELECT t.title, t.bot_id AS "botId",
      latest.failure_code AS "failureCode",
      latest.settings->'foremanModel' AS choice, latest.runtime, latest.execution_device_id AS "executionDeviceId",
      latest.settings->'repositories' AS repositories,
      coalesce(nullif(latest.settings->>'repositoryKey',''), nullif(latest.settings#>>'{automation,repositoryKey}','')) AS "repositoryKey",
      latest.stop_requested_at IS NOT NULL AND latest.outcome IS NULL AS stopping,
      CASE WHEN latest.outcome IS NULL THEN latest.foreman_stream END AS "activeStream",
      EXISTS (SELECT 1 FROM ${agentRuns} r WHERE ${threadExecutionScope}) AS "hasWorker",
      (SELECT a.output ? 'continuation' FROM factory_thread_turns f JOIN factory_attempts a ON a.id=f.attempt_id
         WHERE f.thread_id=t.id AND f.owner_id=t.owner_id AND f.workspace_id=t.workspace_id
         ORDER BY f.created_at,f.attempt_id LIMIT 1) AS "workerFirst",
      ${foremanFlowSubquery(ownerId, sql`t.id`)} AS flow, history.turns
    FROM threads t JOIN bots b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."archivedAt" IS NULL AND b."environmentId"=t.environment_id
    JOIN LATERAL (SELECT f.*, a.output->'foremanStream' AS foreman_stream
      FROM factory_thread_turns f LEFT JOIN factory_attempts a ON a.id=f.attempt_id
      WHERE f.thread_id=t.id AND f.owner_id=t.owner_id AND f.bot_id=t.bot_id
        AND f.workspace_id=t.workspace_id AND f.environment_id=t.environment_id
      ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 1) latest ON true
    ${turnHistory(ownerId,workspaceId,false)}
    WHERE t.id=${threadId} AND t.workspace_id=${workspaceId} AND t.owner_id=${ownerId} AND t.kind='work' AND t.archived_at IS NULL`)
  if (!record) {
    const work = await native()
    const { thread } = work
    if (!thread.ownedByCurrentUser || !thread.issueId) return work
    const first = await firstWorkerAnchor(pool, ownerId, threadId, thread.latestRunId)
    if (!first || first.workspaceId !== workspaceId) return work
    const active = first.question || thread.question || UNFINISHED_RUN_STATUSES.some(s => s === thread.status)
    const foreman = {
      target:active ? 'worker' as const : 'foreman' as const,
      turnId:null, turns:[] as Turn[], before:null, choice:null, model:null, effort:null,
      ...(first.settings.repositoryKey ? { repositoryKeys: [first.settings.repositoryKey] } : {}),
    }
    return { ...work, foreman, thread:{ ...thread, replyAvailable:active ? thread.replyAvailable : true,
      detail:{...thread.detail,botId:first.botId} } }
  }
  const last = record.turns.at(-1)
  if (!last) throw new ActionFailureError('runNotFound')
  const foremanChunks = collectForemanChunks(record.turns, record.activeStream)
  const worker = record.hasWorker ? await (foremanChunks.length ? fullNative() : native()) : null
  if (worker && (!worker.thread.ownedByCurrentUser || worker.thread.threadId !== threadId.toLowerCase()))
    throw new ActionFailureError('runNotFound')
  const factoryFlow = publicForemanFlow(record.flow)
  // Steering a live worker and answering its open question address that run.
  // Once any worker finishes the next request re-enters triage, including PR threads.
  const workerActive = worker && !factoryFlow && (worker.thread.question ||
    UNFINISHED_RUN_STATUSES.some(status => status === worker.thread.status))
  const repositoryKeys = extractForemanRepositoryKeys(record.repositories, record.repositoryKey)
  const foreman = {
    target: workerActive ? 'worker' as const : 'foreman' as const,
    turnId: last.id, ...pageOf(record.turns), model: record.runtime.model, effort: record.runtime.effort ?? null,
    choice: displayedForemanModel({ ownerId, workspaceId, botId: record.botId }, record.runtime, record.executionDeviceId, record.choice),
    ...(repositoryKeys ? { repositoryKeys } : {}),
  }
  // A Worker-originated thread has its own opening prompt. Threads born
  // in Eve already render that prompt from the original Foreman turn.
  const prompt = record.workerFirst && worker ? worker.thread.prompt : ''
  const merged = mergeForemanChunks(worker, threadId, foremanChunks)
  // A question about an existing candidate cannot replace its pending review.
  if (worker && (!factoryFlow || (worker.thread.issueId && last.outcome === 'answer'))) return {
    ...merged, foreman,
    thread: { ...worker.thread, prompt, replyAvailable: workerActive ? worker.thread.replyAvailable : true },
  }
  if (!factoryFlow) throw new ActionFailureError('threadReplaced')
  const status = !last.outcome ? 'running' : last.outcome === 'failed' ? 'failed'
    : last.outcome === 'cancelled' ? 'stopped' : 'succeeded'
  const thread: ForemanThread = {
    id: threadId, threadId, issueId: worker?.thread.issueId ?? null, factoryTaskId: worker?.thread.factoryTaskId ?? null, factoryFlow, prompt,
    latestRunId: worker?.thread.latestRunId ?? null, attempts: worker?.thread.attempts ?? [],
    detail: { ...worker?.thread.detail, name: worker?.thread.detail?.name ?? record.title, botId: record.botId },
    ownedByCurrentUser: true, stopping: record.stopping, status, replyAvailable: !!last.outcome,
    error: last.outcome === 'failed' ? record.failureCode ?? 'coordinatorUnavailable' : null,
  }
  return { ...merged, foreman, thread }
}
