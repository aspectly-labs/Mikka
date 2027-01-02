import 'server-only'
import { jsonbSafeInt, jsonbSafeUuid } from '../primitives/jsonb-predicates'
import { AsyncLocalStorage } from 'node:async_hooks'
import { sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { bindingSchema, factoryOutcome, FactoryError } from '../factory/contract'
import { intakeSchema, resolveInput } from '../factory/intake'
import { contextQuestionAnswerSchema, questionEscalationSchema } from '../factory/questions/schema'
import { verifiedDelegation, type DelegationFacts } from '../factory/foreman-decision'
import { factoryThreadTurns } from '../db/schema'
import type { EveScope } from './scope'

type Tx = Pick<NodePgDatabase, 'execute'>
type Call = { sessionId: string; turnId: string; sourceEventId?: string; name: string; input: unknown }
type SourceCall = Required<Pick<Call, 'sessionId' | 'turnId' | 'sourceEventId'>> & { questionId?: string }
type Worker = {
  scope: EveScope; call: SourceCall; threadId: string | null; issueId: string
  stage?: string; client?: PoolClient; closed?: boolean
  answer?: { taskId: string; answerId: string }
}
// Null means a hosted tool without permission to queue work. Undefined means
// an independent Factory entrypoint which must enforce its own Blueprint.
const active = new AsyncLocalStorage<Worker | null>()
const workers = new Set(['dispatch_run', 'dispatch_bot_computer', 'dispatch_factory_task'])
const controls = new Set(['create_issue', 'intake_factory_request', 'resolve_factory_task', 'stop_factory_task',
  'recover_factory_check', 'answer_factory_context', 'escalate_factory_question', 'send_to_run', 'stop_run'])

async function source(tx: Tx, scope: EveScope, call: SourceCall, recheck = false) {
  const { botChatLockSql } = await import('../threads/foreman-home')
  const key = botChatLockSql(scope.ownerId, scope.botId)
  if (recheck) {
    // The worker already holds the child task lock. Avoid inverting lock
    // order against a concurrent stop or a newly admitted user message.
    const { rows: [lock] } = await tx.execute<{ acquired: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key},0)) AS acquired`)
    if (!lock.acquired) throw new FactoryError('factoryStale')
  } else await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`)
  const { rows: [row] } = await tx.execute<{
    threadId: string | null; kind: string; origin: string; scheduled: boolean; scheduleValid: boolean
    requestId: string; issueId: string | null; delegation: unknown; worker: unknown
  }>(sql`SELECT h.id AS "threadId",e.kind,e.payload->>'source' AS origin,e.payload ? 'schedule' AS scheduled,
    COALESCE(root.id,e.id) AS "requestId",COALESCE(root."issueId",e."issueId") AS "issueId",
    a.output->'delegation' AS delegation,a.output->'botDelegation' AS worker,
    EXISTS(SELECT 1 FROM schedule_occurrences o JOIN user_schedules s ON s.id=o.schedule_id
      WHERE o.id=${jsonbSafeUuid(sql`e.payload->'schedule'`,'occurrenceId')} AND s.id=${jsonbSafeUuid(sql`e.payload->'schedule'`,'scheduleId')}
        AND o.status='succeeded' AND o.result->>'eventId'=e.id::text AND o.result->>'id'=e."issueId"::text
        AND o.result->>'requestedBy'=e."userId" AND s.workspace_id=b."workspaceId") AS "scheduleValid"
    FROM eve_turn_sources t JOIN eve_sessions es ON es.session_id=t.session_id
    JOIN coordinator_events e ON e.id=t.source_event_id AND e."userId"=es.owner_id AND e."botId"=es.bot_id
    JOIN bots b ON b.id=es.bot_id AND b."ownerId"=es.owner_id AND b."workspaceId"=es.workspace_id AND b."archivedAt" IS NULL
    LEFT JOIN coordinator_events root ON root.id=${jsonbSafeUuid(sql`e.payload`, 'taskRequestSourceEventId')}
      AND root."userId"=es.owner_id AND root."botId"=es.bot_id AND root.kind='user_message'
    LEFT JOIN threads h ON h.kind='bot_home' AND h.owner_id=es.owner_id AND h.workspace_id=es.workspace_id
      AND h.bot_id=es.bot_id AND h.environment_id=b."environmentId" AND h.archived_at IS NULL
    LEFT JOIN factory_attempts a ON a.id=e.id
    WHERE t.session_id=${call.sessionId} AND t.turn_id=${call.turnId} AND t.source_event_id=${call.sourceEventId}
      AND es.owner_id=${scope.ownerId} AND es.bot_id=${scope.botId} AND es.workspace_id=${scope.workspaceId} AND es.surface=${scope.surface}
      AND (es.surface<>'web' OR (
        NOT EXISTS (SELECT 1 FROM bot_device_models m WHERE m.bot_id=es.bot_id AND m.owner_id=es.owner_id)
        AND NOT EXISTS (SELECT 1 FROM ${factoryThreadTurns} ft WHERE ft.attempt_id=e.id AND ft.execution_device_id IS NOT NULL)
      ))
      AND (e.kind='user_message' ${call.questionId ? sql`OR (e.kind IN ('run_question','run_blocked') AND EXISTS (
        SELECT 1 FROM factory_questions q JOIN factory_tasks child ON child.id=q."taskId"
        WHERE q.id=${call.questionId} AND q."sourceEventId"=e.id AND q."originRunId"=e."runId" AND q."issueId"=e."issueId"
          AND q."userId"=es.owner_id AND child."botId"=es.bot_id AND child."workspaceId"=es.workspace_id))` : sql``})
      AND e."wakeLastError" IS DISTINCT FROM 'threadReplaced'
      AND e.payload->>'stopRequested' IS DISTINCT FROM 'true' AND e.payload->>'stoppedBeforeTurn' IS DISTINCT FROM 'true'
      AND e.payload->>'planMode' IS DISTINCT FROM 'true' AND (NOT e.payload ? 'taskRequestSourceEventId' OR root.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM eve_turn_settlements x WHERE x.session_id=t.session_id AND x.turn_id=t.turn_id)
    FOR UPDATE OF e`)
  if (!row) throw new FactoryError('factorySourceMismatch')
  // A real automation is already bound to its task by the scheduler. A
  // person's retry of that task is a new Bot turn and has no schedule field.
  if (row.kind !== 'user_message' || (scope.surface === 'slack' && row.origin === 'slack') ||
      (scope.surface === 'web' && row.origin === 'person' && row.scheduled && row.scheduleValid)) {
    return { ...row, threadId: null }
  }
  if (scope.surface !== 'web' || row.origin !== 'person' || row.scheduled || !row.threadId)
    throw new FactoryError('factorySourceMismatch')
  return row
}

const dispatch = z.object({ issueId: z.uuid(), botId: z.uuid().optional(), needsSpec: z.boolean().optional() })
async function dispatchPlan(tx: Tx, scope: EveScope, call: Call) {
  const binding = call.name === 'dispatch_factory_task' ? z.object({ binding: bindingSchema }).parse(call.input).binding : null
  const request = dispatch.parse(binding ?? call.input)
  if (request.botId && request.botId !== scope.botId) throw new FactoryError('factorySourceMismatch')
  const { rows: [task] } = await tx.execute<{ stage: string; status: string; route: unknown }>(sql`SELECT child.*
    FROM issues i LEFT JOIN LATERAL (SELECT stage,status,route FROM factory_tasks
    WHERE "issueId"=i.id AND "userId"=${scope.ownerId} AND "botId"=${scope.botId} AND "workspaceId"=i."workspaceId"
      ${binding ? sql`AND id=${binding.taskId} AND "attemptId"=${binding.attemptId}
        AND "candidateId" IS NOT DISTINCT FROM ${binding.candidateId} AND (revision=${binding.revision}
        OR EXISTS (SELECT 1 FROM factory_events f WHERE f."taskId"=factory_tasks.id AND f.request->'binding'=${JSON.stringify(binding)}::jsonb
          AND ${jsonbSafeInt(sql`f.result->'binding'`,'revision')}=factory_tasks.revision AND f.result ? 'runId'))` : sql``}
    ORDER BY "createdAt" DESC,id DESC LIMIT 1) child ON true
    WHERE i.id=${request.issueId} AND i."workspaceId"=${scope.workspaceId} AND i."ownershipState"='bound'`)
  if (!task) throw new FactoryError('factorySourceMismatch')
  if (binding && (!['spec','execute'].includes(task.stage) || ['cancelled','revoked'].includes(task.status)))
    throw new FactoryError('factoryTransition')
  // The generic placement path can otherwise start a fresh route for an
  // issue still waiting at a gate. Only its own lifecycle may advance it.
  const current = task.stage && !['cancelled','revoked','passed'].includes(task.status) ? task : undefined
  if (current && (!['spec','execute'].includes(current.stage) || ['waiting','blocked'].includes(current.status)))
    throw new FactoryError('factoryTransition')
  return { issueId: request.issueId, facts: { outcome: current ? factoryOutcome(current) : 'detect' as const,
    needsSpec: Boolean(request.needsSpec || current?.stage === 'spec') } }
}

async function prepare(tx: Tx, scope: EveScope, call: Call): Promise<Worker | null> {
  if (!call.sourceEventId || scope.surface === 'factory') throw new FactoryError('factorySourceMismatch')
  const answer = call.name === 'answer_factory_context' ? contextQuestionAnswerSchema.parse(call.input) : undefined
  const questionId = call.name === 'escalate_factory_question' ? questionEscalationSchema.parse(call.input).reference.questionId
    : answer?.reference.questionId
  const event = { sessionId: call.sessionId, turnId: call.turnId, sourceEventId: call.sourceEventId, questionId }
  const entry = await source(tx, scope, event)
  let facts: DelegationFacts | undefined, issueId: string | undefined
  if (call.name === 'intake_factory_request') {
    const intake = intakeSchema.parse(call.input)
    if (entry.requestId !== intake.sourceEventId) throw new FactoryError('factorySourceMismatch')
    if (!intake.missingInformation.length && !intake.missingPermissions.length)
      facts = { needsSpec: intake.needsSpec, outcome: intake.outcome ?? 'detect' }
  } else if (call.name === 'resolve_factory_task') {
    if (resolveInput.parse(call.input).change.sourceEventId !== event.sourceEventId) throw new FactoryError('factorySourceMismatch')
  } else if (workers.has(call.name)) {
    const plan = await dispatchPlan(tx, scope, call)
    issueId = plan.issueId
    if (entry.issueId && entry.issueId !== issueId) throw new FactoryError('factorySourceMismatch')
    facts = plan.facts
  }
  const { threadId } = entry
  const { assertActiveForeman, authorizeForemanDelegation } = await import('../factory/foreman')
  if (!facts) {
    if (threadId) await assertActiveForeman(tx, { ...scope, threadId }, event.sourceEventId)
    if (!answer) return null
    const { taskId, issueId } = answer.reference.binding
    return { scope, call: event, threadId, issueId, answer: { taskId, answerId: answer.answerId } }
  }
  if (!threadId) return issueId ? { scope, call: event, threadId, issueId } : null
  const { stage } = await authorizeForemanDelegation(tx, { ...scope, threadId }, event.sourceEventId, facts)
  // Intake can select a stage. Only a distinct dispatch may allocate its run.
  return issueId ? { scope, call: event, threadId, issueId, stage } : null
}

/** The gateway has checked the signed principal, policy, goal and arguments.
 * Commit the Blueprint choice before any placement or provisioning work. */
export async function withAuthorizedBotTool<T>(scope: EveScope, call: Call, run: () => Promise<T>): Promise<T> {
  if (!workers.has(call.name) && !controls.has(call.name)) return active.run(null, run)
  const { db } = await import('../db')
  const worker = await db.transaction(tx => prepare(tx, scope, call))
  try { return await active.run(worker, run) }
  finally { if (worker) { worker.closed = true; delete worker.client } }
}

/** The child Blueprint independently authorizes its attempt. Also require
 * that the originating Bot has not been superseded while placing the job. */
export async function assertBotWorkerDelegation(tx: PoolClient, userId: string, botId: string | null, issueId: string, stage: string) {
  const worker = active.getStore()
  if (worker === undefined) return
  if (!worker || worker.closed || worker.scope.ownerId !== userId || worker.scope.botId !== botId || worker.issueId !== issueId)
    throw new FactoryError('factorySourceMismatch')
  const { scope, call, threadId } = worker
  const entry = await source(drizzle(tx), scope, call, true)
  if (entry.threadId !== threadId || (entry.issueId && entry.issueId !== issueId)) throw new FactoryError('factorySourceMismatch')
  if (threadId) {
    const { assertActiveForeman } = await import('../factory/foreman')
    await assertActiveForeman(tx, { ...scope, threadId }, call.sourceEventId)
    if (!worker.answer && (entry.worker || stage !== worker.stage || verifiedDelegation(entry.delegation).stage !== stage))
      throw new FactoryError('factoryTransition')
  }
  if (worker.answer) {
    // questionResumes authenticates quotes and records the answer before
    // dispatch. Only that existing question can resume its original stage.
    const result = await tx.query(`SELECT 1 FROM factory_questions WHERE id=$1 AND "taskId"=$2 AND "issueId"=$3
      AND "userId"=$4 AND stage=$5 AND status='answered' AND "answerId"=$6 AND "answerSource"='orchestrator'`,
    [call.questionId, worker.answer.taskId, issueId, userId, stage, worker.answer.answerId])
    if (!result.rowCount) throw new FactoryError('factorySourceMismatch')
  }
  worker.client = tx
}

export async function bindBotWorkerDelegation(tx: PoolClient, taskId: string, attemptId: string, runId: string) {
  const worker = active.getStore()
  if (worker === undefined) return
  if (!worker || worker.closed || worker.client !== tx || (worker.answer && worker.answer.taskId !== taskId))
    throw new FactoryError('factorySourceMismatch')
  if (!worker.threadId || worker.answer) return
  const result = await tx.query(`UPDATE factory_attempts SET output=output || jsonb_build_object('botDelegation',$2::jsonb)
    WHERE id=$1 AND output ? 'delegation' AND NOT output ? 'botDelegation'`,
  [worker.call.sourceEventId, { taskId, attemptId, runId }])
  if (!result.rowCount) throw new FactoryError('factoryStale')
}
