import { randomUUID } from 'node:crypto'
import { mapColumnsInSQLToAlias, sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { verifiedDelegation } from './foreman-decision'
import { resumeWorker } from './blueprint-authority'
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
export async function admitDirectTurn(tx: Transaction, runId: string, userId: string, workspaceId: string | null,
  foremanEventId?: string) {
  if (!workspaceId) throw new ActionFailureError('runInvalid')
  const db = writer(tx)
  const { rows: [run] } = await db.execute<{
    readOnly: boolean; threadId: string; botId: string; priorRunId: string | null; root: boolean | null; continuation: boolean | null; retry: boolean
  }>(sql`
    SELECT (r."agentDefinition"->>'readOnly'='true' AND r."agentDefinition"#>>'{factoryExecution,readOnly}'='true'
        AND r."agentDefinition"#>>'{factoryExecution,outcome}'='answer') IS TRUE AS "readOnly",
      r.thread_id AS "threadId", r."botId", coalesce(r."continuesRunId", r."retryOf") AS "priorRunId",
      r."retryOf" IS NOT NULL AS retry,
      r."dispatchKey" LIKE 'standalone:_%' AND r."dispatchFingerprint"<>'' AS root,
      r."continuesRunId" IS NOT NULL AND r."dispatchFingerprint"<>''
        AND r."dispatchKey"='thread:' || r."continuesRunId"::text || ':' || ${foremanEventId ?? null}::text AS continuation
    FROM ${agentRuns} r WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=${workspaceId}
      AND r.status='queued' AND r."issueId" IS NULL AND r.thread_id IS NOT NULL AND r."deletedAt" IS NULL
      AND r."botId" IS NOT NULL AND r."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
      AND (r."continuesRunId" IS NULL OR r."retryOf" IS NULL) FOR UPDATE OF r`)
  if (!run) throw new ActionFailureError('runInvalid')
  const requireBound = async (id: string, handoff?: string) => {
    const { rows: [bound] } = await db.execute<{ id: string }>(standaloneRunBinding(userId, workspaceId, id, false, handoff))
    if (bound?.id !== run.threadId) throw new ActionFailureError('runInvalid')
  }
  const { rows: [current] } = await db.execute<{
    id: string; runId: string | null; position: number; finished: boolean; foremanEventId: string | null; delegated: boolean; hasWorker: boolean
    waiting: boolean; failed: boolean; delegation:unknown
  }>(sql`SELECT t.id, a."runId", a.position, r."finishedAt" IS NOT NULL AS finished,
      a.output->>'foremanEventId' AS "foremanEventId",a.output->'delegation' AS delegation,
      a.status='waiting' AND t.status='waiting' AND r."stopRequestedAt" IS NULL AS waiting, r.status='failed' AS failed,
      EXISTS (SELECT 1 FROM ${factoryAttempts} old WHERE old."taskId"=t.id AND old."runId" IS NOT NULL) AS "hasWorker",
      t.reason='foreman' AND t.status='passed' AND a.status='passed' AND t.stage='clarify' AND a.stage=t.stage
      AND a."runId" IS NULL AND a.id::text=t.route->>'eventId' AND a.id::text=a.output->>'foremanEventId'
      AND a.output->>'foremanOutcome'='execution' AS delegated
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a.id=t."attemptId"
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r.thread_id=t."threadId" AND r."issueId" IS NULL AND r."deletedAt" IS NULL
      AND r."workspaceId"=t."workspaceId" AND r."userId"=t."userId" AND r."botId"=t."botId"
    WHERE t."threadId"=${run.threadId} AND t."userId"=${userId} AND t."workspaceId"=${workspaceId}
      AND t."botId"=${run.botId} AND t."issueId" IS NULL AND t."sourceEventId" IS NULL
      AND (t.route#>>'{factoryExecution,entrypoint}'='thread' OR t.reason='foreman') AND t."candidateId" IS NULL
      AND t.status<>'revoked'
    FOR UPDATE OF t, a`)
  if (foremanEventId !== undefined && current?.foremanEventId !== foremanEventId) throw new ActionFailureError('runInvalid')
  if (current?.runId) {
    await requireBound(current.runId)
    if (current.runId === runId) return
    if (foremanEventId !== undefined || current.runId !== run.priorRunId || !current.finished) throw new ActionFailureError('runInvalid')
    // Ordinary replies need a new Eve handoff. Only the current worker's
    // question, host recovery or an explicit retry of that failure can resume it.
    const recovery = current.failed && run.retry
    if (current.foremanEventId && !current.waiting && !recovery) throw new ActionFailureError('threadCannotContinue')
  } else if (current) {
    if (!current.delegated || !foremanEventId) throw new ActionFailureError('runInvalid')
    if (run.priorRunId) {
      if (!run.continuation) throw new ActionFailureError('runInvalid')
      await requireBound(run.priorRunId, foremanEventId)
    } else if (!run.root || current.hasWorker) throw new ActionFailureError('runInvalid')
  } else throw new ActionFailureError('runInvalid')
  const source = current.foremanEventId
  if (!source) throw new ActionFailureError('runInvalid')
  const delegation=verifiedDelegation(current.delegation)
  const {stage,digest,transitionIds}=delegation
  if(stage!=='execute' || (delegation.outcome==='answer') !== run.readOnly) throw new ActionFailureError('threadCannotContinue')
  const path={digest,transitionIds,...(delegation.resumedVia?{resumedVia:delegation.resumedVia}:{})}
  const output = { foremanEventId: source, delegation, blueprint:current.runId ? resumeWorker(stage,path) : path }
  const id = current.id
  const attemptId = randomUUID()
  const position = current.position + 1
  const route = sql`jsonb_build_object('outcome', ${delegation.outcome}::text,'eventId',${source}::text,
    'factoryExecution',(SELECT "agentDefinition"->'factoryExecution' FROM ${agentRuns} WHERE id=${runId}))`
  if (current.runId) await syncDirectTurn(tx, current.runId, userId)
  await db.execute(sql`UPDATE ${factoryTasks} SET "attemptId"=${attemptId}, revision=revision+1, stage=${stage},
    status='pending', route=${route}, reason='direct_turn', "updatedAt"=clock_timestamp() WHERE id=${id}`)
  await db.execute(sql`INSERT INTO ${factoryAttempts} (id, "taskId", ordinal, position, stage, status, "runId", reason, output)
    VALUES (${attemptId},${id},${position},${position},${stage},'pending',${runId},'direct_turn',${JSON.stringify(output)}::jsonb)`)
  await requireBound(runId)
  await directTaskChanged(tx, id, userId)
}

// Read the host's persisted result, never a caller-provided answer or a
// candidate from an earlier turn. A late event cannot move a successor.
export async function syncDirectTurn(tx: Transaction, runId: string, userId: string) {
  const db = writer(tx)
  const { rows: [row] } = await db.execute<{
    id: string; attemptId: string; state: string; attemptState: string; status: string; outcome: string | null
    pauseReason: TaskStateRun['pauseReason']; failureDetails: unknown; delegation:unknown
    finished: boolean; stopRequested: boolean; result: string | null; stopReason: string | null; question: boolean | null
  }>(sql`SELECT t.id, t."attemptId", t.status AS state, a.status AS "attemptState", r.status, r.outcome, r."pauseReason",
      a.output->'delegation' AS delegation, ${mapColumnsInSQLToAlias(runFailureBrief, 'r')} AS "failureDetails",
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
  const decision=verifiedDelegation(row.delegation)
  const stage=decision.stage
  const completed = status === 'passed' && (row.result === 'deliverable' || row.result === 'answer') ? row.result : undefined
  const outcome = completed ?? decision.outcome
  await db.execute(sql`UPDATE ${factoryAttempts} SET stage=${stage}, status=${attemptStatus},
    "finishedAt"=(SELECT "finishedAt" FROM ${agentRuns} WHERE id=${runId}),
    output=output || ${JSON.stringify({ outcome, ...(completed ? {blueprint:directThreadReceipt(completed,decision)} : {}) })}::jsonb
    WHERE id=${row.attemptId} AND "taskId"=${row.id}`)
  if (status === row.state) return
  await db.execute(sql`UPDATE ${factoryTasks} SET stage=${stage}, status=${status}, revision=revision+1,
    route=jsonb_set(route,'{outcome}',to_jsonb(${outcome}::text)), "updatedAt"=clock_timestamp()
    WHERE id=${row.id} AND "attemptId"=${row.attemptId}`)
  await directTaskChanged(tx, row.id, userId)
}
