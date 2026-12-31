import {z} from 'zod'
import { and, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { bots, coordinatorEvents, coordinatorMessages } from '../db/schema'
import type {EveScope} from './scope'

export interface EveRetrySource {position:number;id:string;payload:Record<string,unknown>;original:{id:string;issueId:string|null;payload:Record<string,unknown>}}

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

function userEvents(db: typeof import('../db').db, scope: EveScope) {
  const e = coordinatorEvents
  return db.select({id: e.id, issueId: e.issueId, payload: e.payload})
    .from(e).innerJoin(bots, and(eq(bots.id, e.botId), eq(bots.ownerId, e.userId), eq(bots.workspaceId, scope.workspaceId)))
    .where(and(eq(e.userId, scope.ownerId), eq(e.botId, scope.botId), eq(e.kind, 'user_message')))
    .as('owner_events')
}

export async function eveOriginalRequestSource(scope:EveScope,id:string,payload:Record<string,unknown>,issueId: string | null = null) {
  if(payload.taskRequestSourceEventId===undefined)return {id,payload,issueId}
  const parsed=z.uuid().safeParse(payload.taskRequestSourceEventId)
  if(!parsed.success)throw new Error('notFound')
  const { db } = await import('../db')
  const events = userEvents(db, scope)
  const [root] = await db.select().from(events).where(eq(events.id, parsed.data))
  if(!root)throw new Error('notFound')
  return root
}

/** The history position is only a selector. The host-owned user provenance
 * and original immutable event supply the task identity and full payload. */
export async function loadEveRetrySource(scope:EveScope,position:number):Promise<EveRetrySource|null> {
  const { db } = await import('../db')
  const events = userEvents(db, scope), message = coordinatorMessages
  const [row] = await db.select({ id: events.id, issueId: events.issueId, payload: events.payload })
    .from(message).innerJoin(events, sql`${events.id}::text = ${message.message}#>>'{mikkaUserEvent,id}'`)
    .where(and(eq(message.userId,scope.ownerId), eq(message.botId,scope.botId), eq(message.position,position),
      sql`${message.message}->>'role'='user' AND ${message.message} ? 'mikkaFailure'`))
  if(!row)return null
  return {position,id:row.id,payload:row.payload,original:await eveOriginalRequestSource(scope,row.id,row.payload,row.issueId)}
}

export async function eveTaskRequestSource(scope:EveScope,id:string,payload:Record<string,unknown>) {
  const root=await eveOriginalRequestSource(scope,id,payload)
  return root.payload.taskCommand||root.payload.taskDestination||root.payload.profileId||root.payload.taskTitle?root.id:undefined
}
