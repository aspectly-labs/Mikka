import { randomUUID } from 'node:crypto'
import { sql, type SQLWrapper } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { agentRuns, bots, factoryAttempts, factoryEvents, factoryTasks, threads } from '../db/schema'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { directTaskChanged } from '../live/factory'
import { blueprintEntry, blueprintStart, evaluateBlueprintNextStage, resolveBlueprintIntake, stageRequiresGate } from './blueprint-engine'
import { blueprintReceipt, CORE_FACTORY_BLUEPRINT as blueprint } from './blueprint-spec'
import { foremanDelegation, verifiedDelegation, type DelegationFacts } from './foreman-decision'
import { FactoryError, type FactoryStatus } from './contract'
import { syncDirectTurn } from './direct-turn-store'
import { factoryEventId } from './event-id'
import { publicFactoryState } from './public-flow'
import type { ThreadFactoryFlow } from './thread-turn'

export type ForemanScope = { ownerId: string; workspaceId: string; botId: string; threadId: string }
export type ForemanOutcome = 'answer' | 'question' | 'execution' | 'cancelled' | 'failed'
type Transaction = PoolClient | Pick<NodePgDatabase, 'execute'>
type Task = {
  taskId: string; attemptId: string; position: number; reason: string; status: FactoryStatus
  runId: string | null; runFinished: boolean; eventId: string
  digest:string; stage:string; attemptStage:string; delegation:unknown
}

function writer(tx: Transaction) {
  return 'execute' in tx ? tx : drizzle(tx)
}

// Lock in Bot → Thread → Factory order, including the very first turn. A
// detached Task or a Thread moved to another Bot cannot acquire this receipt.
async function lockThread(db: Pick<NodePgDatabase, 'execute'>, scope: ForemanScope) {
  const { rows } = await db.execute(sql`SELECT th.id FROM ${bots} b JOIN ${threads} th
    ON th.bot_id=b.id AND th.workspace_id=b."workspaceId" AND th.owner_id=b."ownerId" AND th.environment_id=b."environmentId"
    WHERE b."ownerId"=${scope.ownerId} AND b.id=${scope.botId} AND b."workspaceId"=${scope.workspaceId}
      AND b."archivedAt" IS NULL AND th.id=${scope.threadId} AND th.archived_at IS NULL
      AND th.issue_id IS NULL AND th.kind IN ('work','bot_home')
    FOR SHARE OF b FOR UPDATE OF th`)
  if (!rows.length) throw new FactoryError('factoryNotFound')
  const { rows: [task] } = await db.execute<Task>(sql`SELECT t.id AS "taskId", t."attemptId", a.position, t.reason,
      t.status,t.stage,a.stage AS "attemptStage",a.output->'blueprint'->>'digest' AS digest,
      a.output->'delegation' AS delegation,a."runId", r."finishedAt" IS NOT NULL AND r.status IN ('succeeded','failed','cancelled','stopped')
      AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL AS "runFinished", a.output->>'foremanEventId' AS "eventId"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a.id=t."attemptId"
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."botId"=t."botId" AND r.thread_id=t."threadId" AND r."issueId" IS NULL AND r."deletedAt" IS NULL
    WHERE t."threadId"=${scope.threadId} AND t."userId"=${scope.ownerId} AND t."workspaceId"=${scope.workspaceId}
      AND t."botId"=${scope.botId} AND t."issueId" IS NULL AND t."sourceEventId" IS NULL AND t."candidateId" IS NULL
    FOR UPDATE OF t,a`)
  if (task && (task.status === 'revoked' || !['foreman', 'direct_turn'].includes(task.reason)))
    throw new FactoryError('factoryStale')
  return task
}

/** A source UUID identifies its immutable triage attempt even after a handoff.
 * The caller owns the transaction and the message. Neither is copied here. */
export async function admitForemanTurn(tx: Transaction, scope: ForemanScope, eventId: string): Promise<{ taskId: string; attemptId: string }> {
  if (!z.uuid().safeParse(eventId).success) throw new FactoryError('factoryInvalid')
  const db = writer(tx)
  const task = await lockThread(db, scope)
  const { rows: [prior] } = await db.execute<{ taskId: string; source: string }>(sql`
    SELECT "taskId", output->>'foremanEventId' AS source FROM ${factoryAttempts} WHERE id=${eventId}`)
  if (prior) {
    if (prior.taskId !== task?.taskId || prior.source !== eventId) throw new FactoryError('factorySourceMismatch')
    return { taskId: prior.taskId, attemptId: eventId }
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
  const output = JSON.stringify({ foremanEventId: eventId, blueprint: blueprintReceipt(blueprintStart(blueprint)) })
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
  assertEntry(await lockThread(writer(tx),scope),eventId)
}

// Reserve the transition before any tool can construct a Worker. A subsequent
// callback can consume only this exact choice, never select a new path.
export async function authorizeForemanDelegation(tx:Transaction,scope:ForemanScope,eventId:string,facts:DelegationFacts) {
  const db=writer(tx)
  const task=assertEntry(await lockThread(db,scope),eventId)
  const decision=foremanDelegation(facts)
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
  const task = await lockThread(db, scope)
  if (!task || task.attemptId !== eventId || task.reason !== 'foreman' || task.eventId !== eventId || task.status !== 'running') return
  await db.execute(sql`UPDATE ${factoryAttempts} SET status='waiting' WHERE id=${eventId} AND "taskId"=${task.taskId}`)
  await db.execute(sql`UPDATE ${factoryTasks} SET status='waiting', revision=revision+1, "updatedAt"=clock_timestamp() WHERE id=${task.taskId}`)
  await directTaskChanged(tx, task.taskId, scope.ownerId)
}

/** A reply passes through the Blueprint handoff without opening a candidate,
 * approval or publication. Only an execution can subsequently bind a worker. */
export async function settleForemanTurn(tx: Transaction, scope: ForemanScope, eventId: string, outcome: ForemanOutcome): Promise<void> {
  const db = writer(tx)
  const task = await lockThread(db, scope)
  if (!task) throw new FactoryError('factoryNotFound')
  const { taskId } = task
  const { rows: [receipt] } = await db.execute<{ outcome: ForemanOutcome }>(sql`
    SELECT result->>'outcome' AS outcome FROM ${factoryEvents} WHERE "taskId"=${taskId} AND "eventId"=${eventId}`)
  if (receipt) {
    if (receipt.outcome !== outcome) throw new FactoryError('factoryStale')
    return
  }
  assertEntry(task,eventId)
  const status = outcome === 'question' ? 'waiting' : outcome === 'answer' || outcome === 'execution' ? 'passed' : outcome
  const answer = outcome === 'answer'
  const delegation=outcome==='execution' ? verifiedDelegation(task.delegation) : null
  const edges=delegation?.transitionIds.slice() ?? blueprintStart(blueprint)
  if(answer) {
    const direct=resolveBlueprintIntake(blueprint,{outcome:'answer',directAnswer:true})
    if (direct.stage!=='approval' || stageRequiresGate(blueprint,direct.stage,'answer')) throw new FactoryError('factoryTransition')
    edges.splice(0,edges.length,...direct.transitionIds)
  }
  const output=()=>JSON.stringify({foremanEventId:eventId,foremanOutcome:outcome,
    ...(delegation ? {delegation} : {}),blueprint:blueprintReceipt(edges)})
  await db.execute(sql`UPDATE ${factoryAttempts} SET status=${status}, output=output||${output()}::jsonb, "finishedAt"=clock_timestamp()
    WHERE id=${eventId} AND "taskId"=${taskId}`)
  const attemptId = answer ? factoryEventId('foreman-handoff', eventId) : eventId
  if (answer) {
    const finish = evaluateBlueprintNextStage(blueprint, { currentInternalStage: 'approval', outcome: 'answer' })
    if (finish.matchedTransition.to !== 'completed') throw new FactoryError('factoryTransition')
    edges.push(...finish.transitionIds)
    const position = task.position + 1
    await db.execute(sql`INSERT INTO ${factoryAttempts} (id,"taskId",ordinal,position,stage,status,reason,output,"finishedAt")
      VALUES (${attemptId},${taskId},${position},${position},'approval','passed','foreman',${output()}::jsonb,clock_timestamp())`)
  }
  const route = JSON.stringify({ outcome: delegation?.outcome ?? (answer ? 'answer':'detect'), eventId })
  await db.execute(sql`UPDATE ${factoryTasks} SET status=${status}, stage=${answer ? 'approval' : 'clarify'},
    "attemptId"=${attemptId}, route=${route}::jsonb, revision=revision+1, "updatedAt"=clock_timestamp() WHERE id=${taskId}`)
  await db.execute(sql`INSERT INTO ${factoryEvents} ("taskId","eventId",request,result)
    VALUES (${taskId},${eventId},'{"action":"foreman"}',${JSON.stringify({ outcome, attemptId })}::jsonb)`)
  await directTaskChanged(tx, taskId, scope.ownerId)
}

export type ForemanSnapshot = {
  stage: 'clarify' | 'approval'; status: FactoryStatus; outcome?: ForemanOutcome
  createdAt: string; finishedAt: string | null
}

/** The same correlated read serves Bot home, work Thread and compact polls.
 * Delegated work is projected by its execution, never counted twice. */
export function foremanFlowSubquery(ownerId: string, threadId: string | SQLWrapper) {
  return sql<ForemanSnapshot | null>`(SELECT jsonb_build_object('stage',fm_t.stage,'status',fm_t.status,
      'outcome',fm_a.output->>'foremanOutcome','createdAt',fm_a."createdAt",'finishedAt',fm_a."finishedAt")
    FROM ${factoryTasks} fm_t JOIN ${factoryAttempts} fm_a ON fm_a."taskId"=fm_t.id AND fm_a.id=fm_t."attemptId"
    JOIN ${threads} fm_th ON fm_th.id=fm_t."threadId" AND fm_th.owner_id=fm_t."userId" AND fm_th.workspace_id=fm_t."workspaceId"
      AND fm_th.bot_id=fm_t."botId" AND fm_th.archived_at IS NULL AND fm_th.issue_id IS NULL
    JOIN ${bots} fm_b ON fm_b.id=fm_t."botId" AND fm_b."ownerId"=fm_t."userId" AND fm_b."workspaceId"=fm_t."workspaceId"
      AND fm_b."environmentId"=fm_th.environment_id AND fm_b."archivedAt" IS NULL
    WHERE fm_t."userId"=${ownerId} AND fm_t."threadId"=${threadId} AND fm_t."issueId" IS NULL AND fm_t.reason='foreman'
      AND fm_a."runId" IS NULL AND fm_t.status=fm_a.status AND fm_t.stage=fm_a.stage AND fm_a.output->>'foremanEventId'=fm_t.route->>'eventId')`
}

export function publicForemanFlow(snapshot?: ForemanSnapshot | null): ThreadFactoryFlow | undefined {
  if (!snapshot || snapshot.outcome === 'execution') return
  const answered = snapshot.stage === 'approval' && snapshot.outcome === 'answer'
  const flow = publicFactoryState(snapshot, { answered, createdAt: snapshot.createdAt, finishedAt: snapshot.finishedAt })
  if (flow.completion === 'answered') return { ...flow, stages: ['triage', 'handoff', 'completed'] }
  return { ...flow, stages: flow.stage === 'triage' ? ['triage'] : ['triage', flow.stage] }
}
