import 'server-only'
import { sql } from 'drizzle-orm'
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

/** The canonical Bot Thread and the original Factory ledger own the work.
 * Eve retains the already-bound native operation and turn, not a separate queue. */
export async function acceptEveFactoryGoal(tx: Transaction, scope: EveScope, sourceEventId: string) {
  if (!deploymentSwitch('factoryRouting') || !deploymentSwitch('factoryLifecycle'))
    throw new FactoryError('factoryLifecycleUnavailable')
  const { ownerId,workspaceId,botId } = scope
  const thread = await ensureDirectThreadHome(tx,{ ownerId,workspaceId,botId })
  if (thread.ownerId !== ownerId || thread.workspaceId !== workspaceId || thread.botId !== botId ||
      thread.kind !== 'bot_home' || thread.archivedAt) throw new FactoryError('factoryNotFound')
  const query = captureDatabaseQuery(tx)
  const {rowCount} = await query.query(`SELECT 1 FROM factory_tasks WHERE thread_id=$1 AND "sourceEventId"=$2
    AND "userId"=$3 AND "workspaceId"=$4 AND "botId"=$5 AND route->>'origin'='eve'`,[thread.id,sourceEventId,ownerId,workspaceId,botId])
  if (rowCount) return
  return insertFactoryRoute(query,{ userId:ownerId,workspaceId,botId,threadId:thread.id },
    threadWorkRoute(sourceEventId,'eve','detect'))
}

/** Only the existing durable Goal advances its admitted Factory work. A
 * completed answer is not proof of a PR; repo delivery uses its own receipt. */
export async function advanceEveFactoryGoal(tx: Query, scope: Pick<EveScope,'ownerId'|'botId'>, identity: {
  sessionId:string; goalId:string; generation:number; turnId?:string;
}, phase: Phase) {
  const { sessionId,goalId,generation,turnId } = identity
  const stream = turnId && phase === 'complete' ? eveStreamId(sessionId,turnId) : null
  const { rows:[work] } = await tx.execute<{ id:string; attemptId:string; prior:FactoryStatus; response:boolean }>(sql`
    SELECT t.id,t."attemptId",t.status AS prior,(${stream}::text IS NOT NULL AND EXISTS (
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
    : phase === 'complete' && work.response ? ['passed','Eve delivered a response in the Thread. No pull request was verified.']
    : phase === 'complete' ? ['blocked','The goal ended without a confirmed Thread response.']
    : ['blocked','The native Eve Goal is blocked.']
  const event = factoryEventId('eve-goal',JSON.stringify([goalId,generation,phase,turnId ?? null]))
  const { rows } = await tx.execute(sql`
    INSERT INTO factory_events ("taskId","eventId",request,result)
    VALUES (${work.id}::uuid,${event}::uuid,${JSON.stringify({ goalId,generation,phase,turnId:turnId ?? null })}::jsonb,
      ${JSON.stringify({status,reason})}::jsonb)
    ON CONFLICT ("taskId","eventId") DO NOTHING RETURNING "eventId"`)
  if (!rows.length) return work.prior
  await tx.execute(sql`UPDATE factory_attempts SET status=${status},reason=${reason},
      output=output || ${JSON.stringify({ nativeEve:{ sessionId,goalId,generation,turnId:turnId ?? null } })}::jsonb,
      "finishedAt"=CASE WHEN ${status} IN ('passed','blocked','cancelled') THEN now() END
    WHERE id=${work.attemptId}::uuid AND "taskId"=${work.id}::uuid`)
  await tx.execute(sql`UPDATE factory_tasks SET status=${status},reason=${reason},revision=revision+1,"updatedAt"=now()
    WHERE id=${work.id}::uuid`)
  return status
}
