import 'server-only'
import { and, asc, desc, isNull, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { coordinatorEvents, coordinatorMessages, coordinatorSessions } from '@/lib/db/schema'
import { chatProjectionHash } from './chat-projection-version'
import { coordinatorChatState } from './chat-state'
import { compactChatToolMetadata } from './chat-projection'
import type { ChatToolMetadataRow } from './chat-tool-metadata'
import { coordinatorLeaseActive } from './lease'
import { nativePendingForChat } from '../eve/pending'
import { chatReader, eventsOf, INBOX_BATCH, messagesOf, sessionOf } from './triage-store'

export type ChatReadObservation = { expiries: Date[]; observedAt: number }

/** The sidebar, full chat and version reads use the same session and inbox deadlines. */
export function chatReadObservation(
  sessions: ReadonlyArray<Parameters<typeof coordinatorLeaseActive>[0]>,
  waiting: Parameters<typeof coordinatorChatState>[1],
  now: Date,
): ChatReadObservation {
  return {
    expiries: [
      ...sessions.flatMap(session => coordinatorLeaseActive(session, now) && session?.leaseUntil ? [session.leaseUntil] : []),
      ...waiting.flatMap(event => event.tier !== 'background' && event.kind !== 'matter_handoff' && event.wakeAttempts === 1 && event.wakeLeaseUntil && event.wakeLeaseUntil > now ? [event.wakeLeaseUntil] : []),
    ],
    observedAt: now.getTime(),
  }
}

/** Only aggregates leave PostgreSQL. Restoring tool labels needs the same
 * snapshot as the hash. Ordinary reads skip the metadata projection. */
export async function chatPrefix(userId: string, botId: string, through: number, cursor?: number) {
  const parts = cursor === undefined ? sql`null` : compactChatToolMetadata
  const rows = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message, parts: parts.as('parts') })
    .from(coordinatorMessages).where(and(messagesOf(userId, botId), sql`${coordinatorMessages.position} <= ${through}`)).orderBy(desc(coordinatorMessages.position)).limit(200).as('chat_prefix')
  const hash = sql<string>`md5(coalesce(string_agg(${rows.id}::text || ':' || md5(${rows.message}::text), ',' order by ${rows.position}), ''))`
  if (cursor === undefined) {
    const [result] = await db.select({ hash }).from(rows)
    return { hash: chatProjectionHash(result.hash), rows: undefined }
  }
  const [result] = await db.select({
    hash,
    rows: sql<ChatToolMetadataRow[]>`coalesce(jsonb_agg(jsonb_build_object('position', ${rows.position}, 'parts', ${rows.parts}) order by ${rows.position}) filter (where ${rows.position} >= ${Math.max(0, cursor - 199)} and jsonb_array_length(${rows.parts}) > 0), '[]'::jsonb)`,
  }).from(rows)
  return { ...result, hash: chatProjectionHash(result.hash) }
}

/** What a chat poll needs to know without reading the conversation: its version and live state. */
interface ChatVersionRecord {
  /** Changes whenever the chat's stored messages (the latest `limit`) or its waiting inbox change. */
  version: string
  cursor: number
  streamRunId?: string
  working: boolean
  error: string | null
  cause?: string
}

/**
 * The chat's version, computed in the database from the same latest `limit`
 * messages `chatView` shows (a hash of each message), plus its waiting inbox
 * and state. Only a few dozen bytes leave the database, where `chatView`
 * sends the messages themselves.
 */
export async function chatVersion(userId: string, limit = 200, botId: string): Promise<ChatVersionRecord> {
  const { expiries: _expiries, observedAt: _observedAt, ...version } = await chatVersionState(userId, limit, botId)
  return version
}

export async function chatVersionState(userId: string, limit = 200, botId: string): Promise<ChatVersionRecord & ChatReadObservation> {
  await chatReader(userId, botId)
  const sessionRead = db.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil, lastError: coordinatorSessions.lastError, lastErrorAt: coordinatorSessions.lastErrorAt, failureVersion: sql<string>`md5(coalesce(${coordinatorSessions.lastFailure}::text, ''))`.as('failureVersion') })
    .from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1).as('chat_session')
  const latest = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message, createdAt: coordinatorMessages.createdAt })
    .from(coordinatorMessages).where(messagesOf(userId, botId)).orderBy(desc(coordinatorMessages.position)).limit(limit).as('latest')
  const storedRead = db.select({
    last: sql<number>`coalesce(max(${latest.position}), 0)::int`.as('last'),
    hash: sql<string>`md5(coalesce(string_agg(${latest.id}::text || ':' || md5(${latest.message}::text), ',' order by ${latest.position}), ''))`.as('hash'),
    role: sql<string | null>`(array_agg(${latest.message}->>'role' order by ${latest.position} desc))[1]`.as('role'),
    streamId: sql<string | null>`(array_agg(${latest.message}->>'mikkaStreamId' order by ${latest.position} desc))[1]`.as('streamId'),
    createdAt: sql<string | null>`(array_agg(${latest.createdAt} order by ${latest.position} desc))[1]`.as('createdAt'),
  }).from(latest).as('chat_stored')
  const waitingRead = db.select({ id: coordinatorEvents.id, payloadVersion: sql<string>`md5(${coordinatorEvents.payload}::text)`.as('payloadVersion'), kind: coordinatorEvents.kind, tier: coordinatorEvents.tier, wakeAttempts: coordinatorEvents.wakeAttempts, wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil, wakeLastError: coordinatorEvents.wakeLastError, createdAt: coordinatorEvents.createdAt }).from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt)))
    .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH).as('chat_waiting')
  type WaitingRow = Pick<typeof coordinatorEvents.$inferSelect, 'id' | 'kind' | 'tier' | 'wakeAttempts' | 'wakeLastError'> & { payloadVersion: string; wakeLeaseUntil: string | null; createdAt: string }
  const [snapshot] = await db.select({ nativePending: nativePendingForChat(userId, botId), leaseHolder: sessionRead.leaseHolder, leaseUntil: sessionRead.leaseUntil, lastError: sessionRead.lastError, lastErrorAt: sessionRead.lastErrorAt, failureVersion: sessionRead.failureVersion,
    stored: { last: storedRead.last, hash: storedRead.hash, role: storedRead.role, streamId: storedRead.streamId, createdAt: storedRead.createdAt },
    waiting: sql<WaitingRow[]>`coalesce((select jsonb_agg(to_jsonb(${sql.identifier('chat_waiting')}) order by ${waitingRead.createdAt}) from ${waitingRead}), '[]'::jsonb)`,
  }).from(storedRead).leftJoin(sessionRead, sql`true`)
  const { stored } = snapshot
  const waiting = snapshot.waiting.map(event => ({ ...event, createdAt: new Date(event.createdAt), wakeLeaseUntil: event.wakeLeaseUntil ? new Date(event.wakeLeaseUntil) : null }))
  const lastMessage = stored.role ? { role: stored.role, ...(stored.streamId ? { streamId: stored.streamId } : {}), ...(stored.createdAt ? { createdAt: new Date(stored.createdAt) } : {}) } : undefined
  const now = new Date()
  return {
    version: chatProjectionHash(`${limit}|${stored.hash}|${snapshot.failureVersion ?? ''}|${waiting.map(event => `${event.id}:${event.payloadVersion}`).join(',')}`),
    cursor: stored.last,
    ...(coordinatorLeaseActive(snapshot) && snapshot.leaseHolder?.startsWith('wrun_') ? { streamRunId: snapshot.leaseHolder } : {}),
    ...coordinatorChatState(snapshot, waiting, now, lastMessage),
    ...chatReadObservation([snapshot], waiting, now),
  }
}
