import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import type { ThreadHomeDb } from '../threads/store'
import { captureDatabaseQuery } from '../db/commit-effects'
import { deploymentSwitch } from '../deployment-switches'
import { eveStreamId } from '../eve/stream-id'
import type { EveScope } from '../eve/scope'
import { ensureDirectThreadHome } from '../threads/runtime-wiring'
import { FactoryError, type FactoryStatus } from './contract'
import { factoryEventId } from './event-id'
import { insertFactoryRoute } from './initial-route'
import { threadWorkRoute } from './thread-work'
import type { db } from '../db'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Query = Pick<Transaction,'execute'>
type Phase = 'starting' | 'active' | 'paused' | 'blocked' | 'complete' | 'cleared'

type NativeScope = Pick<EveScope,'ownerId'|'workspaceId'|'botId'>

/** Existing native work uses one Bot Thread and one Factory task receipt.
 * The native operation, not the Factory ledger, owns the provider and run. */
async function acceptNativeEveWork(executor: ThreadHomeDb, query: Pick<PoolClient,'query'>, scope: NativeScope,
  sourceEventId: string, outcome: 'answer' | 'detect') {
  if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle'))
    throw new FactoryError('factoryLifecycleUnavailable')
  const { ownerId,workspaceId,botId } = scope
  const thread = await ensureDirectThreadHome(executor,{ ownerId,workspaceId,botId })
  if (thread.ownerId !== ownerId || thread.workspaceId !== workspaceId || thread.botId !== botId ||
      thread.kind !== 'bot_home' || thread.archivedAt) throw new FactoryError('factoryNotFound')
  const {rows:[prior]} = await query.query(`SELECT id,"attemptId",route->>'outcome' outcome FROM factory_tasks WHERE thread_id=$1 AND "sourceEventId"=$2
    AND "userId"=$3 AND "workspaceId"=$4 AND "botId"=$5 AND route->>'origin'='eve'`,[thread.id,sourceEventId,ownerId,workspaceId,botId])
  if (prior) {
    if (prior.outcome !== outcome) throw new FactoryError('factoryReplayMismatch')
    return { id:prior.id as string,attemptId:prior.attemptId as string }
  }
  return insertFactoryRoute(query,{ userId:ownerId,workspaceId,botId,threadId:thread.id },
    threadWorkRoute(sourceEventId,'eve',outcome))
}

export function acceptEveFactoryGoal(tx: Transaction, scope: EveScope, sourceEventId: string, outcome: 'answer' | 'detect' = 'detect') {
  return acceptNativeEveWork(tx,captureDatabaseQuery(tx),scope,sourceEventId,outcome)
}

/** Only the Schedule writer calls this while holding the approved occurrence
 * and membership. Its canonical ID stays unchanged when transport retries. */
export async function acceptScheduledEveFactoryWork(tx: PoolClient, scope: NativeScope, occurrenceId: string) {
  const work = await acceptNativeEveWork(drizzle(tx),tx,scope,occurrenceId,'answer')
  await recordNativeEveStatus(drizzle(tx),work,factoryEventId('scheduled-eve-read',occurrenceId),
    {kind:'scheduled_eve_read',occurrenceId},'running','The authorized read is queued for native Eve.')
}

/** This is called after the existing durable Schedule report has written its
 * actual answer. It's the same transaction holding the authorized occurrence. */
export async function settleScheduledEveFactoryWork(tx: PoolClient, scope: NativeScope, occurrenceId:string,
  status:'succeeded'|'failed'|'cancelled'|'skipped', hasResponse:boolean) {
  const { rows:[work] } = await tx.query<{id:string; attemptId:string}>(`SELECT t.id,t."attemptId"
    FROM factory_tasks t JOIN threads th ON th.id=t.thread_id
    JOIN factory_events e ON e."taskId"=t.id AND e."eventId"=$5
      AND e.request->>'kind'='scheduled_eve_read' AND e.request->>'occurrenceId'=($1::uuid)::text
    WHERE t."sourceEventId"=$1::uuid AND t."userId"=$2 AND t."workspaceId"=$3 AND t."botId"=$4
      AND th.kind='bot_home' AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId" AND th.bot_id=t."botId"
      AND t.route->>'origin'='eve' AND t.route->>'outcome'='answer' AND t.stage='execute' AND t.status='running'
    FOR UPDATE OF t`,[occurrenceId,scope.ownerId,scope.workspaceId,scope.botId,factoryEventId('scheduled-eve-read',occurrenceId)])
  if (!work) return
  const [outcome,reason]:[FactoryStatus,string] = status === 'succeeded' && hasResponse
    ? ['passed','The authorized scheduled read delivered its answer in the Thread.']
    : status === 'cancelled' || status === 'skipped' ? ['cancelled','The scheduled read did not run.']
    : ['blocked','The scheduled read did not deliver an answer.']
  await recordNativeEveStatus(drizzle(tx),work,factoryEventId('scheduled-eve-result',occurrenceId),
    {kind:'scheduled_eve_result',occurrenceId},outcome,reason)
}

async function recordNativeEveStatus(tx:Query, work:{id:string;attemptId:string}, event:string, request:object,
  status:FactoryStatus, reason:string, output = {}) {
  const { rows } = await tx.execute(sql`
    INSERT INTO factory_events ("taskId","eventId",request,result)
    VALUES (${work.id}::uuid,${event}::uuid,${JSON.stringify(request)}::jsonb,${JSON.stringify({status,reason})}::jsonb)
    ON CONFLICT ("taskId","eventId") DO NOTHING RETURNING "eventId"`)
  if (!rows.length) return false
  await tx.execute(sql`UPDATE factory_attempts SET status=${status},reason=${reason},output=output || ${JSON.stringify(output)}::jsonb,
      "finishedAt"=CASE WHEN ${status} IN ('passed','blocked','cancelled') THEN now() END
    WHERE id=${work.attemptId}::uuid AND "taskId"=${work.id}::uuid`)
  await tx.execute(sql`UPDATE factory_tasks SET status=${status},reason=${reason},revision=revision+1,"updatedAt"=now()
    WHERE id=${work.id}::uuid`)
  return true
}

/** Only the existing durable Goal advances its admitted Factory work. A
 * completed answer is not proof of a PR; repo delivery uses its own receipt. */
export async function advanceEveFactoryGoal(tx: Query, scope: Pick<EveScope,'ownerId'|'botId'>, identity: {
  sessionId:string; goalId:string; generation:number; turnId?:string;
}, phase: Phase) {
  const { sessionId,goalId,generation,turnId } = identity
  const stream = turnId && phase === 'complete' ? eveStreamId(sessionId,turnId) : null
  const { rows:[work] } = await tx.execute<{ id:string; attemptId:string; prior:FactoryStatus; outcome:string; response:boolean }>(sql`
    SELECT t.id,t."attemptId",t.status AS prior,t.route->>'outcome' AS outcome,(${stream}::text IS NOT NULL AND EXISTS (
      SELECT 1 FROM eve_turn_settlements receipt
      JOIN eve_projection_receipts projected ON projected.session_id=receipt.session_id AND projected.event_key=receipt.turn_id
      JOIN coordinator_messages m ON m."userId"=s.owner_id AND m."botId"=s.bot_id
        AND m.message->>'mikkaStreamId'=${stream} AND m.message->>'role'='assistant'
        AND NOT (m.message ? 'mikkaFailure') AND NOT (m.message ? 'mikkaStopped')
      WHERE receipt.session_id=s.session_id AND receipt.turn_id=${turnId ?? null} AND receipt.completed_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.message->'content')='array'
          THEN m.message->'content' ELSE '[]'::jsonb END) part WHERE part->>'type'='text' AND btrim(part->>'text')<>'')
    )) AS response
    FROM eve_sessions s JOIN eve_bot_goal_operations start ON start.session_id=s.session_id AND start.kind='start'
    JOIN eve_bot_goals g ON g.session_id=s.session_id AND g.id=start.goal_id
    JOIN factory_tasks t ON t."sourceEventId"=start.source_event_id AND t."userId"=s.owner_id
      AND t."workspaceId"=s.workspace_id AND t."botId"=s.bot_id AND t.route->>'origin'='eve' AND t."issueId" IS NULL
    JOIN threads th ON th.id=t.thread_id AND th.kind='bot_home' AND th.bot_id=s.bot_id
      AND th.owner_id=s.owner_id AND th.workspace_id=s.workspace_id AND th.archived_at IS NULL
    WHERE s.session_id=${sessionId} AND s.surface='web' AND s.owner_id=${scope.ownerId} AND s.bot_id=${scope.botId}::uuid
      AND g.id=${goalId}::uuid AND g.generation=${generation} AND g.status=${phase} AND t.stage='execute'
    FOR UPDATE OF t`)
  if (!work) return null
  if (work.prior === 'passed' || work.prior === 'cancelled') return work.prior
  const [status,reason]:[FactoryStatus,string] = phase === 'active' ? ['running','The native Eve Goal is running.']
    : phase === 'starting' ? ['pending','Waiting for the native Eve Goal delivery.']
    : phase === 'paused' ? ['waiting','The native Eve Goal is paused.']
    : phase === 'cleared' ? ['cancelled','The native Eve Goal was cleared.']
    : phase === 'complete' && work.response && work.outcome === 'answer' ? ['passed','Eve delivered the requested answer in the Thread. No pull request was verified.']
    : phase === 'complete' && work.response ? ['waiting','Eve delivered a response. Confirm the expected deliverable before marking the work complete.']
    : phase === 'complete' ? ['blocked','The goal ended without a confirmed Thread response.']
    : ['blocked','The native Eve Goal is blocked.']
  const event = factoryEventId('eve-goal',JSON.stringify([goalId,generation,phase,turnId ?? null]))
  const changed = await recordNativeEveStatus(tx,work,event,{goalId,generation,phase,turnId:turnId ?? null},status,reason,
    {nativeEve:{sessionId,goalId,generation,turnId:turnId ?? null}})
  return changed ? status : work.prior
}
