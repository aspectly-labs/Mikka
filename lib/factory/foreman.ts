import { randomUUID } from 'node:crypto'
import { sql, type SQLWrapper } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { agentRuns, bots, factoryAttempts, factoryEvents, factoryTasks, threads } from '../db/schema'
import { ActionFailureError } from '../action-error'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { directTaskChanged } from '../live/factory'
import { blueprintEntry, blueprintStart, foremanResultPath } from './blueprint-engine'
import { blueprintReceipt, CORE_FACTORY_BLUEPRINT as blueprint } from './blueprint-spec'
import { foremanDelegation, verifiedDelegation, type DelegationFacts } from './foreman-decision'
import { FactoryError, type FactoryStatus } from './contract'
import { syncDirectTurn } from './direct-turn-store'
import { factoryEventId } from './event-id'
import { publicFactoryStage, publicFactoryState } from './public-flow'
import type { ThreadFactoryFlow } from './thread-turn'

export type ForemanScope = { ownerId: string; workspaceId: string; botId: string; threadId: string }
export type ForemanOutcome = 'answer' | 'question' | 'execution' | 'cancelled' | 'failed'
type Transaction = PoolClient | Pick<NodePgDatabase, 'execute'>
type Task = {
  taskId: string; attemptId: string; position: number; reason: string; status: FactoryStatus
  runId: string | null; runFinished: boolean; eventId: string
  digest:string; stage:string; attemptStage:string; delegation:unknown; continuation?:DelegationFacts['continuation']
}

function writer(tx: Transaction) {
  return 'execute' in tx ? tx : drizzle(tx)
}

// Lock in Bot → Thread → Factory order, including the very first turn. A
// detached Task or a Thread moved to another Bot cannot acquire this receipt.
async function lockThread(db: Pick<NodePgDatabase, 'execute'>, scope: ForemanScope) {
  const { rows } = await db.execute<{ kind: string }>(sql`SELECT th.kind FROM ${bots} b JOIN ${threads} th
    ON th.bot_id=b.id AND th.workspace_id=b."workspaceId" AND th.owner_id=b."ownerId" AND th.environment_id=b."environmentId"
    WHERE b."ownerId"=${scope.ownerId} AND b.id=${scope.botId} AND b."workspaceId"=${scope.workspaceId}
      AND b."archivedAt" IS NULL AND th.id=${scope.threadId} AND th.archived_at IS NULL
      AND (th.issue_id IS NULL OR (th.kind='work' AND EXISTS (
        SELECT 1 FROM ${agentRuns} work WHERE work.thread_id=th.id AND work."issueId"=th.issue_id
          AND work."userId"=th.owner_id AND work."workspaceId"=th.workspace_id AND work."botId"=th.bot_id
          AND work."deletedAt" IS NULL AND work."threadReplacedBy" IS NULL)))
      AND th.kind IN ('work','bot_home')
    FOR SHARE OF b FOR UPDATE OF th`)
  if (!rows.length) throw new FactoryError('factoryNotFound')
  const { rows: [task] } = await db.execute<Task>(sql`SELECT t.id AS "taskId", t."attemptId", a.position, t.reason,
      t.status,t.stage,a.stage AS "attemptStage",a.output->'blueprint'->>'digest' AS digest,
      a.output->'delegation' AS delegation,a.output->'continuation' AS continuation,a."runId", r."finishedAt" IS NOT NULL AND r.status IN ('succeeded','failed','cancelled','stopped')
      AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL AS "runFinished", a.output->>'foremanEventId' AS "eventId"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a.id=t."attemptId"
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."botId"=t."botId" AND r.thread_id=t."threadId" AND r."issueId" IS NULL AND r."deletedAt" IS NULL
    WHERE t."threadId"=${scope.threadId} AND t."userId"=${scope.ownerId} AND t."workspaceId"=${scope.workspaceId}
      AND t."botId"=${scope.botId} AND t."issueId" IS NULL AND t."sourceEventId" IS NULL AND t."candidateId" IS NULL
    FOR UPDATE OF t,a`)
  if (task && (task.status === 'revoked' || !['foreman', 'direct_turn'].includes(task.reason)))
    throw new FactoryError('factoryStale')
  return { task, kind: rows[0].kind }
}

/** A source UUID identifies its immutable triage attempt even after a handoff.
 * The caller owns the transaction and the message. Neither is copied here. */
export async function admitForemanTurn(tx: Transaction, scope: ForemanScope & { expectedQuestionId?: string | null }, eventId: string, continuation?: Awaited<ReturnType<typeof import('../tenant-data/foreman-work').boundWorkerContext>>): Promise<{ taskId: string; attemptId: string }> {
  if (!z.uuid().safeParse(eventId).success) throw new FactoryError('factoryInvalid')
  const db = writer(tx)
  const { task, kind } = await lockThread(db, scope)
  const { rows: [prior] } = await db.execute<{ taskId: string; source: string }>(sql`
    SELECT "taskId", output->>'foremanEventId' AS source FROM ${factoryAttempts} WHERE id=${eventId}`)
  if (prior) {
    if (prior.taskId !== task?.taskId || prior.source !== eventId) throw new FactoryError('factorySourceMismatch')
    return { taskId: prior.taskId, attemptId: eventId }
  }
  // A Bot has one ongoing transcript. A stale tab or an unaddressed
  // submission must never answer or supersede another pending question.
  if (kind === 'bot_home') {
    const questionId = task?.status === 'waiting' ? assertEntry(task, task.attemptId).eventId : null
    if (questionId !== (scope.expectedQuestionId ?? null)) throw new ActionFailureError('threadReplaced')
  }
  if (task?.reason === 'direct_turn') {
    if (!task.runId || !task.runFinished) throw new FactoryError('factoryStale')
    const { rows: [source] } = await db.execute<{ id: string }>(standaloneRunBinding(scope.ownerId, scope.workspaceId, task.runId))
    if (source?.id !== scope.threadId) throw new FactoryError('factoryStale')
    await syncDirectTurn(tx, task.runId, scope.ownerId)
  }
  const taskId = task?.taskId ?? randomUUID()
  const position = (task?.position ?? 0) + 1
  const entry=blueprintEntry(blueprint)
  if (entry!=='clarify') throw new FactoryError('factoryTransition')
  const route = JSON.stringify({ outcome: 'detect', eventId })
  const output = JSON.stringify({ foremanEventId: eventId, continuation, blueprint: blueprintReceipt(continuation ? [] : blueprintStart(blueprint)) })
  if (task) {
    // A newer queued/steering message owns the next turn. Late callbacks
    // for its predecessor must not publish a second result on this Thread.
    if (task.reason === 'foreman' && (task.status === 'running' || task.status === 'waiting')) {
      await db.execute(sql`UPDATE ${factoryAttempts} SET status='cancelled', reason='superseded',
        "finishedAt"=clock_timestamp() WHERE id=${task.attemptId} AND "taskId"=${taskId} AND "finishedAt" IS NULL`)
    }
    await db.execute(sql`UPDATE ${factoryTasks} SET "attemptId"=${eventId}, stage=${entry}, status='running',
      reason='foreman', route=${route}::jsonb, revision=revision+1, "updatedAt"=clock_timestamp() WHERE id=${taskId}`)
  } else {
    await db.execute(sql`INSERT INTO ${factoryTasks}
      (id,"userId","workspaceId","botId","threadId","attemptId",stage,status,route,reason)
      VALUES (${taskId},${scope.ownerId},${scope.workspaceId},${scope.botId},${scope.threadId},${eventId},
        ${entry},'running',${route}::jsonb,'foreman')`)
  }
  await db.execute(sql`INSERT INTO ${factoryAttempts} (id,"taskId",ordinal,position,stage,status,reason,output)
    VALUES (${eventId},${taskId},${position},${position},${entry},'running','foreman',${output}::jsonb)`)
  await directTaskChanged(tx, taskId, scope.ownerId)
  return { taskId, attemptId: eventId }
}

function assertEntry(task:Task|undefined,eventId:string) {
  if(!task || task.attemptId!==eventId || task.eventId!==eventId || task.reason!=='foreman' || task.runId ||
      !['running','waiting'].includes(task.status) || task.stage!==blueprintEntry(blueprint) || task.attemptStage!==task.stage ||
      task.digest!==blueprintReceipt([]).digest) throw new FactoryError('factoryStale')
  return task
}

export async function assertActiveForeman(tx:Transaction,scope:ForemanScope,eventId:string) {
  assertEntry((await lockThread(writer(tx),scope)).task,eventId)
}

// Reserve the transition before any tool can construct a Worker. A subsequent
// callback can consume only this exact choice, never select a new path.
export async function authorizeForemanDelegation(tx:Transaction,scope:ForemanScope,eventId:string,facts:DelegationFacts) {
  const db=writer(tx)
  const task=assertEntry((await lockThread(db,scope)).task,eventId)
  const decision=foremanDelegation(task.continuation ? {...facts, continuation:task.continuation} : facts)
  if(task.delegation) {
    const saved=verifiedDelegation(task.delegation)
    if(saved.outcome!==facts.outcome || saved.needsSpec!==facts.needsSpec) throw new FactoryError('factoryStale')
    return saved
  }
  await db.execute(sql`UPDATE ${factoryAttempts}
    SET output=output||${JSON.stringify({delegation:decision})}::jsonb
    WHERE id=${eventId} AND "taskId"=${task.taskId}`)
  return decision
}

/** Native ask_question suspends the same turn. Leave the attempt open so a
 * resumed answer, stop, or failure can still settle that exact source. */
export async function waitForForemanAnswer(tx: Transaction, scope: ForemanScope, eventId: string) {
  const db = writer(tx)
  const { task } = await lockThread(db, scope)
  if (!task || task.attemptId !== eventId || task.reason !== 'foreman' || task.eventId !== eventId || task.status !== 'running') return
  assertEntry(task,eventId)
  const { status } = foremanResultPath(blueprint, 'question')
  await db.execute(sql`UPDATE ${factoryAttempts} SET status=${status} WHERE id=${eventId} AND "taskId"=${task.taskId}`)
  await db.execute(sql`UPDATE ${factoryTasks} SET status=${status}, revision=revision+1, "updatedAt"=clock_timestamp() WHERE id=${task.taskId}`)
  await directTaskChanged(tx, task.taskId, scope.ownerId)
}

/** A reply passes through the Blueprint handoff without opening a candidate,
 * approval or publication. Only an execution can subsequently bind a worker. */
export async function settleForemanTurn(tx: Transaction, scope: ForemanScope, eventId: string, outcome: ForemanOutcome): Promise<void> {
  const db = writer(tx)
  const { task } = await lockThread(db, scope)
  if (!task) throw new FactoryError('factoryNotFound')
  const { taskId } = task
  const { rows: [receipt] } = await db.execute<{ outcome: ForemanOutcome }>(sql`
    SELECT result->>'outcome' AS outcome FROM ${factoryEvents} WHERE "taskId"=${taskId} AND "eventId"=${eventId}`)
  if (receipt) {
    if (receipt.outcome !== outcome) throw new FactoryError('factoryStale')
    return
  }
  assertEntry(task,eventId)
  const reply = outcome === 'question' || outcome === 'answer' ? foremanResultPath(blueprint, outcome) : undefined
  const status = reply?.status ?? (outcome === 'execution' ? 'passed' : outcome)
  const delegation = outcome === 'execution' ? verifiedDelegation(task.delegation) : null
  const edges = delegation?.transitionIds ?? reply?.intake ?? blueprintStart(blueprint)
  const output = (path: readonly string[]) => JSON.stringify({ foremanEventId: eventId, foremanOutcome: outcome,
    ...(delegation ? { delegation } : {}), blueprint: blueprintReceipt(path) })
  await db.execute(sql`UPDATE ${factoryAttempts} SET status=${status}, output=output||${output(edges)}::jsonb, "finishedAt"=clock_timestamp()
    WHERE id=${eventId} AND "taskId"=${taskId}`)
  const handoff = reply?.handoff
  const attemptId = handoff ? factoryEventId('foreman-handoff', eventId) : eventId
  if (handoff) {
    const position = task.position + 1
    await db.execute(sql`INSERT INTO ${factoryAttempts} (id,"taskId",ordinal,position,stage,status,reason,output,"finishedAt")
      VALUES (${attemptId},${taskId},${position},${position},${handoff.stage},'passed','foreman',${output(handoff.transitionIds)}::jsonb,clock_timestamp())`)
  }
  const route = JSON.stringify({ outcome: delegation?.outcome ?? (outcome === 'answer' ? 'answer':'detect'), eventId })
  await db.execute(sql`UPDATE ${factoryTasks} SET status=${status}, stage=${handoff?.stage ?? task.stage},
    "attemptId"=${attemptId}, route=${route}::jsonb, revision=revision+1, "updatedAt"=clock_timestamp() WHERE id=${taskId}`)
  await db.execute(sql`INSERT INTO ${factoryEvents} ("taskId","eventId",request,result)
    VALUES (${taskId},${eventId},'{"action":"foreman"}',${JSON.stringify({ outcome, attemptId })}::jsonb)`)
  await directTaskChanged(tx, taskId, scope.ownerId)
}

export type ForemanSnapshot = {
  questionId: string | null
  stage: 'clarify' | 'approval'; status: FactoryStatus; outcome?: ForemanOutcome
  visited: ('clarify' | 'approval')[]
  createdAt: string; finishedAt: string | null
}

// Use the same attempt and ordered visits for the sidebar, Bot and thread.
// The two fixed SQL aliases are fm_t for the task and fm_a for its current attempt.
export const currentForemanAttempt = sql`JOIN ${factoryAttempts} fm_a ON fm_a."taskId"=fm_t.id AND fm_a.id=fm_t."attemptId"
      AND fm_a."runId" IS NULL AND fm_t.status=fm_a.status AND fm_t.stage=fm_a.stage AND fm_a.output->>'foremanEventId'=fm_t.route->>'eventId'
      AND fm_a.output#>>'{blueprint,digest}'=${blueprintReceipt([]).digest}`

export const foremanSnapshot = sql<ForemanSnapshot>`jsonb_build_object('stage',fm_t.stage,'status',fm_t.status,
      'questionId',CASE WHEN fm_t.status='waiting' THEN fm_a.output->>'foremanEventId' END,
      'visited',ARRAY(
        SELECT visit.stage FROM ${factoryAttempts} visit
        WHERE visit."taskId"=fm_t.id AND visit.stage IN ('clarify','approval')
          AND visit.output->>'foremanEventId'=fm_t.route->>'eventId'
          AND visit.output#>>'{blueprint,digest}'=${blueprintReceipt([]).digest}
        ORDER BY visit.position
      ),'outcome',fm_a.output->>'foremanOutcome','createdAt',fm_a."createdAt",'finishedAt',fm_a."finishedAt")`

/** The same correlated read serves Bot home, work Thread and compact polls.
 * Delegated work is projected by its execution, never counted twice. */
export function foremanFlowSubquery(ownerId: string, threadId: string | SQLWrapper, view: 'conversation' | 'overview' = 'conversation') {
  return sql<ForemanSnapshot | null>`(SELECT ${foremanSnapshot}
    FROM ${factoryTasks} fm_t ${currentForemanAttempt}
    JOIN ${threads} fm_th ON fm_th.id=fm_t."threadId" AND fm_th.owner_id=fm_t."userId" AND fm_th.workspace_id=fm_t."workspaceId"
      AND fm_th.bot_id=fm_t."botId" AND fm_th.archived_at IS NULL
    JOIN ${bots} fm_b ON fm_b.id=fm_t."botId" AND fm_b."ownerId"=fm_t."userId" AND fm_b."workspaceId"=fm_t."workspaceId"
      AND fm_b."environmentId"=fm_th.environment_id AND fm_b."archivedAt" IS NULL
    WHERE fm_t."userId"=${ownerId} AND fm_t."threadId"=${threadId} AND fm_t."issueId" IS NULL AND fm_t.reason='foreman'
      ${view === 'overview' ? sql`AND fm_a.output->>'foremanOutcome' IS DISTINCT FROM 'execution'` : sql``})`
}

export function publicForemanFlow(snapshot?: ForemanSnapshot | null): ThreadFactoryFlow | undefined {
  if (!snapshot || snapshot.outcome === 'execution') return
  const answered = snapshot.outcome === 'answer'
  const stages = snapshot.visited.map(stage => publicFactoryStage(stage, 'running', false))
  // Only attempts from this turn and this definition count. The latest
  // status alone cannot prove that Eve visited a required handoff.
  if (answered) {
    const { handoff } = foremanResultPath(blueprint, 'answer')
    if (snapshot.visited[0] !== blueprintEntry(blueprint) || snapshot.visited.length !== (handoff ? 2 : 1) ||
        snapshot.visited.at(-1) !== snapshot.stage || (handoff && snapshot.stage !== handoff.stage)) return
  }
  const flow = publicFactoryState(snapshot, { answered, createdAt: snapshot.createdAt, finishedAt: snapshot.finishedAt })
  if (flow.stage === 'completed' || flow.stage === 'cancelled') stages.push(flow.stage)
  return { ...flow, stages }
}
