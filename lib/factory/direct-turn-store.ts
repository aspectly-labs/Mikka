import { randomUUID } from 'node:crypto'
import { mapColumnsInSQLToAlias, sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { agentRuns, factoryAttempts, factoryTasks } from '../db/schema'
import { directTaskChanged } from '../live/factory'
import { jsonbText } from '../primitives/jsonb-predicates'
import { readCompactRunFailure, runFailureBrief } from '../run-failure-projection'
import type { TaskStateRun } from '../task-state'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { directThreadReceipt, turnStatus } from './thread-turn'

type Transaction = PoolClient | Pick<NodePgDatabase, 'execute'>
function writer(tx: Transaction) {
  return 'execute' in tx ? tx : drizzle(tx)
}

// The authorized execution owns a single turn. Keep one Factory task per
// thread and one attempt per execution, including host-created successors.
// No synthetic issue, Coordinator event, candidate or publication is needed.
export async function admitDirectTurn(tx: Transaction, runId: string, userId: string, workspaceId: string | null) {
  if (!workspaceId) throw new ActionFailureError('runInvalid')
  const db = writer(tx)
  const { rows: [run] } = await db.execute<{
    threadId: string; botId: string; priorRunId: string | null; root: boolean | null
  }>(sql`
    SELECT r.thread_id AS "threadId", r."botId", coalesce(r."continuesRunId", r."retryOf") AS "priorRunId",
      r."dispatchKey" LIKE 'standalone:_%' AND r."dispatchFingerprint"<>'' AS root
    FROM ${agentRuns} r WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=${workspaceId}
      AND r.status='queued' AND r."issueId" IS NULL AND r.thread_id IS NOT NULL AND r."deletedAt" IS NULL
      AND r."botId" IS NOT NULL AND r."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
      AND (r."continuesRunId" IS NULL OR r."retryOf" IS NULL) FOR UPDATE OF r`)
  if (!run) throw new ActionFailureError('runInvalid')
  const requireBound = async (id: string) => {
    const { rows: [bound] } = await db.execute<{ id: string }>(standaloneRunBinding(userId, workspaceId, id))
    if (bound?.id !== run.threadId) throw new ActionFailureError('runInvalid')
  }
  const { rows: [current] } = await db.execute<{
    id: string; runId: string; position: number; finished: boolean
  }>(sql`SELECT t.id, a."runId", a.position, r."finishedAt" IS NOT NULL AS finished
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a.id=t."attemptId"
    JOIN ${agentRuns} r ON r.id=a."runId" AND r.thread_id=t."threadId" AND r."issueId" IS NULL
      AND r."workspaceId"=t."workspaceId" AND r."userId"=t."userId" AND r."botId"=t."botId"
    WHERE t."threadId"=${run.threadId} AND t."userId"=${userId} AND t."workspaceId"=${workspaceId}
      AND t."botId"=${run.botId} AND t."issueId" IS NULL AND t."sourceEventId" IS NULL
      AND t.route#>>'{factoryExecution,entrypoint}'='thread' AND t."candidateId" IS NULL
    FOR UPDATE OF t, a`)
  if (current) {
    await requireBound(current.runId)
    if (current.runId === runId) return
    if (current.runId !== run.priorRunId || !current.finished) throw new ActionFailureError('runInvalid')
  } else if (run.priorRunId || !run.root) throw new ActionFailureError('runInvalid')
  const id = current?.id ?? randomUUID()
  const attemptId = randomUUID()
  const position = (current?.position ?? 0) + 1
  const route = sql`jsonb_build_object('outcome', 'deliverable',
    'factoryExecution',(SELECT "agentDefinition"->'factoryExecution' FROM ${agentRuns} WHERE id=${runId}))`
  if (current) {
    // The previous run may have ended through stop, quota or machine recovery.
    await syncDirectTurn(tx, current.runId, userId)
    await db.execute(sql`UPDATE ${factoryTasks} SET "attemptId"=${attemptId}, revision=revision+1, stage='clarify',
      status='pending', route=${route}, reason='direct_turn', "updatedAt"=clock_timestamp() WHERE id=${id}`)
  } else {
    await db.execute(sql`INSERT INTO ${factoryTasks} (id, "userId", "workspaceId", "botId", "threadId", "attemptId", stage, status, route, reason)
      VALUES (${id},${userId},${workspaceId},${run.botId},${run.threadId},${attemptId},'clarify','pending',${route},'direct_turn')`)
  }
  await db.execute(sql`INSERT INTO ${factoryAttempts} (id, "taskId", ordinal, position, stage, status, "runId", reason, output)
    VALUES (${attemptId},${id},${position},${position},'clarify','pending',${runId},'direct_turn',
      jsonb_build_object('blueprint',${JSON.stringify(directThreadReceipt())}::jsonb))`)
  await requireBound(runId)
  await directTaskChanged(tx, id, userId)
}

// Read the host's persisted result, never a caller-provided answer or a
// candidate from an earlier turn. A late event cannot move a successor.
export async function syncDirectTurn(tx: Transaction, runId: string, userId: string) {
  const db = writer(tx)
  const { rows: [row] } = await db.execute<{
    id: string; attemptId: string; state: string; attemptState: string; status: string; outcome: string | null
    pauseReason: TaskStateRun['pauseReason']; failureDetails: unknown
    finished: boolean; stopRequested: boolean; result: string | null; stopReason: string | null; question: boolean | null
  }>(sql`SELECT t.id, t."attemptId", t.status AS state, a.status AS "attemptState", r.status, r.outcome, r."pauseReason",
      ${mapColumnsInSQLToAlias(runFailureBrief, 'r')} AS "failureDetails",
      r."finishedAt" IS NOT NULL AS finished, r."stopRequestedAt" IS NOT NULL AS "stopRequested",
      ${jsonbText(sql`r.report`, 'factoryOutcome')} AS result, r."stopReason",
      r.report ? 'question' OR r.report->'openQuestions' <> '[]'::jsonb AS question
    FROM ${agentRuns} r JOIN ${factoryAttempts} a ON a."runId"=r.id
    JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."attemptId"=a.id
    WHERE r.id=${runId} AND r."userId"=${userId} AND r."issueId" IS NULL AND r."deletedAt" IS NULL
      AND t."threadId"=r.thread_id AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId" AND t."botId"=r."botId"
      AND t."issueId" IS NULL AND t."sourceEventId" IS NULL AND t."candidateId" IS NULL
      AND t.route#>>'{factoryExecution,entrypoint}'='thread' AND t.status NOT IN ('revoked','cancelled')
      AND a.stage IN ('clarify','execute') AND t.stage=a.stage FOR UPDATE OF t,a`)
  if (!row) return
  const status = turnStatus({ ...row, runId, failureDetails: readCompactRunFailure(row.failureDetails) },
    { outcome: row.result, stopReason: row.stopReason, question: row.question })
  // A quota retry ends the paused execution as failed. Keep that fact even
  // when the public task was already blocked before the retry.
  const attemptStatus = status === 'blocked' && row.status === 'failed' ? 'failed' : status
  if (status === row.state && attemptStatus === row.attemptState) return
  const stage = status === 'passed' ? 'execute' : 'clarify'
  const completed = status === 'passed' && (row.result === 'deliverable' || row.result === 'answer') ? row.result : undefined
  const outcome = completed ?? 'deliverable'
  await db.execute(sql`UPDATE ${factoryAttempts} SET stage=${stage}, status=${attemptStatus},
    "finishedAt"=(SELECT "finishedAt" FROM ${agentRuns} WHERE id=${runId}),
    output=jsonb_build_object('outcome',${outcome}::text,'blueprint',${JSON.stringify(directThreadReceipt(completed))}::jsonb) WHERE id=${row.attemptId} AND "taskId"=${row.id}`)
  if (status === row.state) return
  await db.execute(sql`UPDATE ${factoryTasks} SET stage=${stage}, status=${status}, revision=revision+1,
    route=jsonb_set(route,'{outcome}',to_jsonb(${outcome}::text)), "updatedAt"=clock_timestamp()
    WHERE id=${row.id} AND "attemptId"=${row.attemptId}`)
  await directTaskChanged(tx, row.id, userId)
}
