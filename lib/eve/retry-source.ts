import {z} from 'zod'
import { and, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { coordinatorEvents, coordinatorMessages } from '../db/schema'
import type {EveScope} from './scope'

export interface EveRetrySource {position:number;id:string;payload:Record<string,unknown>;taskRequestSourceEventId:string}

/** A failed native session can be replaced before the owner retries. Only the
 * latest user message in this Bot may supply that previous turn. */
export async function latestEveRetryPosition(scope:EveScope) {
  const { db } = await import('../db')
  const mine = and(eq(coordinatorMessages.userId, scope.ownerId), eq(coordinatorMessages.botId, scope.botId))
  const latest = db.select({ position: coordinatorMessages.position, message: coordinatorMessages.message })
    .from(coordinatorMessages)
    .where(and(mine, sql`${coordinatorMessages.message}->>'role' = 'user'`, sql`NOT ${coordinatorMessages.message} ? 'mikkaSuperseded'`))
    .orderBy(desc(coordinatorMessages.position)).limit(1).as('latest_user_message')
  const sessionId = sql<string>`retry_turn.session_id`
  const turnId = sql<string>`retry_turn.turn_id`
  const reply = alias(coordinatorMessages, 'failed_retry_reply')
  const [row] = await db.select({ position: latest.position, sessionId, turnId }).from(latest)
    .innerJoin(coordinatorEvents, and(
      eq(coordinatorEvents.userId, scope.ownerId), eq(coordinatorEvents.botId, scope.botId), eq(coordinatorEvents.kind, 'user_message'),
      sql`${coordinatorEvents.id}::text = ${latest.message}#>>'{mikkaUserEvent,id}'`,
    ))
    .innerJoin(sql`eve_turn_sources AS retry_turn`, sql`retry_turn.source_event_id = ${coordinatorEvents.id}`)
    .innerJoin(sql`eve_sessions AS retry_session`, sql`retry_session.session_id = ${sessionId}
      AND retry_session.owner_id = ${scope.ownerId} AND retry_session.bot_id = ${scope.botId}
      AND retry_session.workspace_id = ${scope.workspaceId} AND retry_session.surface = ${scope.surface}`)
    .innerJoin(reply, and(
      eq(reply.userId, scope.ownerId), eq(reply.botId, scope.botId),
      sql`${reply.message}->>'role' = 'assistant'`,
      sql`${reply.message}->>'mikkaStreamId' = 'eve:' || ${sessionId} || ':' || ${turnId}`,
      sql`${reply.message} ? 'mikkaFailure'`,
    ))
    .where(and(sql`${latest.message} ? 'mikkaFailure'`, sql`NOT ${latest.message} ? 'mikkaRetried'`))
    .orderBy(desc(reply.position)).limit(1)
  return row
}

export async function eveOriginalRequestSource(scope:EveScope,id:string,payload:Record<string,unknown>) {
  if(payload.taskRequestSourceEventId===undefined)return {id,payload}
  const parsed=z.uuid().safeParse(payload.taskRequestSourceEventId)
  if(!parsed.success)throw new Error('notFound')
  const {pool}=await import('../db')
  const root=(await pool.query<{id:string;payload:Record<string,unknown>}>(`SELECT e.id,e.payload FROM coordinator_events e JOIN bots b ON b.id=e."botId" AND b."ownerId"=e."userId"
    WHERE e.id=$1 AND e."userId"=$2 AND e."botId"=$3 AND b."workspaceId"=$4 AND e.kind='user_message'`,[parsed.data,scope.ownerId,scope.botId,scope.workspaceId])).rows[0]
  if(!root)throw new Error('notFound')
  return root
}

/** The history position is only a selector. The host-owned user provenance
 * and original immutable event supply the task identity and full payload. */
export async function loadEveRetrySource(scope:EveScope,position:number):Promise<EveRetrySource|null> {
  const {pool}=await import('../db')
  const row=(await pool.query<{id:string;payload:Record<string,unknown>}>(`SELECT e.id,e.payload FROM coordinator_messages m
    JOIN coordinator_events e ON e.id::text=m.message#>>'{mikkaUserEvent,id}' AND e."userId"=m."userId" AND e."botId"=m."botId"
    JOIN bots b ON b.id=e."botId" AND b."ownerId"=e."userId" AND b."workspaceId"=$4
    WHERE m."userId"=$1 AND m."botId"=$2 AND m.position=$3 AND m.message->>'role'='user' AND m.message ? 'mikkaFailure' AND e.kind='user_message'`,[scope.ownerId,scope.botId,position,scope.workspaceId])).rows[0]
  if(!row)return null
  return {position,...row,taskRequestSourceEventId:(await eveOriginalRequestSource(scope,row.id,row.payload)).id}
}

export async function eveTaskRequestSource(scope:EveScope,id:string,payload:Record<string,unknown>) {
  const root=await eveOriginalRequestSource(scope,id,payload)
  return root.payload.taskCommand||root.payload.taskDestination||root.payload.profileId||root.payload.taskTitle?root.id:undefined
}
