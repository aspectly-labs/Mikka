import 'server-only'
import { and, asc, desc, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { COORDINATOR_WELCOME_MARK } from '@/lib/agent-welcome'
import { HANDOFF_PREFIX, QUIET_REPLY } from '@/lib/attention/handoff'
import { db } from '@/lib/db'
import { coordinatorEvents, coordinatorMessages, coordinatorSessions } from '@/lib/db/schema'
import { publicBotChatTurn, type BotChatLatestTurn, type ThreadFactoryFlow } from '@/lib/factory/thread-turn'
import { jsonbFlagIsNotTrue, jsonbFlagIsTrue, jsonbUnsetOrFalse } from '@/lib/primitives/jsonb-predicates'
import { chatProjectionHash } from './chat-projection-version'
import { coordinatorChatState, failedWaitingEvent, type CoordinatorChatState, type LastMessage } from './chat-state'
import { coordinatorLeaseActive } from './lease'
import { nativePendingForChat } from '../eve/pending'
import { chatReader, eventsOf, INBOX_BATCH, messagesOf, sessionOf } from './triage-store'

const ARTIFACT_CITATION_PATTERN = '\\[\\[artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\]\\]'
// btrim's second argument is a character set. Match ECMAScript trim() in
// the full chat reader, including ideographic space and the BOM.
const TRIM_WHITESPACE = ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

export type LatestBotTurnRow =
  | { kind: 'reply'; createdAt: string; stopped?: boolean }
  | { kind: 'welcome_failed'; createdAt: string; error: string; failureCategory?: string }
  | { kind: 'person'; createdAt: string; native?: boolean; error?: string; failureCategory?: string }

function latestBotTurnKindSql(message: SQLWrapper): SQL<string | null> {
  const notSuperseded = jsonbUnsetOrFalse(message, 'mikkaSuperseded')
  const displayKind = sql`${message}#>>'{mikkaDisplay,kind}'`
  const hasFailure = sql`nullif(${message}->>'mikkaFailure', '') is not null`
  const stopped = jsonbFlagIsTrue(message, 'mikkaStopped')
  const rawText = sql`case
    when jsonb_typeof(${message}->'content') = 'string' then ${message}->>'content'
    when jsonb_typeof(${message}->'content') = 'array' then coalesce((
      select string_agg(part->>'text', chr(10))
      from jsonb_array_elements(${message}->'content') part
      where part->>'type' = 'text'
    ), '')
    else '' end`
  const scheduleEvent = sql`${message} ? 'mikkaScheduleResult' and (
    jsonb_typeof(${message}->'mikkaScheduleResult'->'task') = 'object'
    or ${message}->'content' is null
    or ${message}->'content' in ('null'::jsonb, '[]'::jsonb, '""'::jsonb)
  )`
  // Tool calls and reasoning can be visible without an answer. A stopped turn is
  // explicit, otherwise wait for committed text or an actual artifact event.
  const assistantReply = sql`(${stopped}
    or (jsonb_typeof(${message}->'content') = 'string' and btrim(${message}->>'content', ${TRIM_WHITESPACE}) not in ('', ${QUIET_REPLY}))
    or case when jsonb_typeof(${message}->'content') = 'array' then exists (
      select 1 from jsonb_array_elements(${message}->'content') part
      where (part->>'type' = 'text' and btrim(coalesce(part->>'text', ''), ${TRIM_WHITESPACE}) not in ('', ${QUIET_REPLY}))
    ) else false end)`
  return sql<string | null>`case
    when not (${notSuperseded}) then null
    when ${message} ? 'mikkaDisplay' then case
      when ${displayKind} = 'person' and ${jsonbFlagIsNotTrue(message, 'mikkaRetried')} then 'person'
      when ${displayKind} = 'reply' and (${stopped} or btrim(coalesce(${message}#>>'{mikkaDisplay,text}', ''), ${TRIM_WHITESPACE}) not in ('', ${QUIET_REPLY})) then 'reply'
      when ${displayKind} = 'welcome' and ${hasFailure} then 'welcome_failed'
      when ${displayKind} = 'event' and (
        (case when jsonb_typeof(${message}#>'{mikkaDisplay,artifacts}') = 'array' then jsonb_array_length(${message}#>'{mikkaDisplay,artifacts}') > 0 else false end)
        or (${message}#>>'{mikkaDisplay,line,kind}' = 'artifact' and split_part(coalesce(${message}->>'content', ''), chr(10), 1) ~* ${ARTIFACT_CITATION_PATTERN})
      ) then 'reply'
      else null end
    when ${message} ? 'mikkaEvent' then case
      when ${message}#>>'{mikkaEvent,eventKind}' = 'artifact_submitted'
        and split_part(coalesce(${message}->>'content', ''), chr(10), 1) ~* ${ARTIFACT_CITATION_PATTERN} then 'reply'
      else null end
    when ${message}->>'role' = 'user' then case
      when ${jsonbFlagIsTrue(message, 'mikkaRetried')} then null
      when ${rawText} like ${`${COORDINATOR_WELCOME_MARK}%`} then case when ${hasFailure} then 'welcome_failed' else null end
      when ${rawText} like ${`${HANDOFF_PREFIX}%`} then null
      when not (${message} ? 'mikkaUserEvent') and ${rawText} like '[Event]%' then case
        when split_part(${rawText}, chr(10), 1) ~* ${ARTIFACT_CITATION_PATTERN} then 'reply'
        else null end
      else 'person' end
    when ${message}->>'role' = 'assistant' then case
      when ${scheduleEvent} then null
      when ${assistantReply} then 'reply'
      else null end
    else null end`
}

function latestTurnJsonSql(fields: {
  kind: SQLWrapper
  createdAt: SQLWrapper
  stopped: SQLWrapper
  native: SQLWrapper
  error: SQLWrapper
  failureCategory: SQLWrapper
}): SQL<LatestBotTurnRow> {
  return sql<LatestBotTurnRow>`jsonb_strip_nulls(jsonb_build_object(
    'kind', ${fields.kind},
    'createdAt', ${fields.createdAt},
    'stopped', case when ${fields.stopped} then true end,
    'native', case when ${fields.native} then true end,
    'error', ${fields.error},
    'failureCategory', ${fields.failureCategory}
  ))`
}

/** Compact latest non-event turn snapshot for tail/windowed chatView reads inside the same SQL statement. */
export function latestBotTurnSubquery(userId: string, botId: string, limit = 200): SQL<LatestBotTurnRow | null> {
  const payload = latestTurnJsonSql({
    kind: sql`latest_turn."turnKind"`,
    createdAt: sql`latest_turn."createdAt"`,
    stopped: sql`latest_turn.stopped`,
    native: sql`latest_turn.native`,
    error: sql`latest_turn.error`,
    failureCategory: sql`latest_turn."failureCategory"`,
  })
  return sql<LatestBotTurnRow | null>`(select ${payload} from (
    select ${latestBotTurnKindSql(coordinatorMessages.message)} as "turnKind",
      ${coordinatorMessages.createdAt} as "createdAt",
      ${jsonbFlagIsTrue(coordinatorMessages.message, 'mikkaStopped')} as stopped,
      ${jsonbFlagIsTrue(coordinatorMessages.message, 'mikkaEveAccepted')} as native,
      nullif(${coordinatorMessages.message}->>'mikkaFailure', '') as error,
      nullif(${coordinatorMessages.message}#>>'{mikkaFailureDetails,category}', '') as "failureCategory",
      ${coordinatorMessages.position} as position
    from ${coordinatorMessages}
    where ${messagesOf(userId, botId)}
    order by ${coordinatorMessages.position} desc
    limit ${limit}
  ) latest_turn where latest_turn."turnKind" is not null order by latest_turn.position desc limit 1)`
}

export function parseLatestBotTurn(row: LatestBotTurnRow | null | undefined): BotChatLatestTurn | null {
  if (!row) return null
  if (row.kind === 'reply') {
    return { kind: 'reply', createdAt: row.createdAt, ...(row.stopped ? { stopped: true } : {}) }
  }
  if (row.kind === 'welcome_failed') {
    return {
      kind: 'welcome_failed',
      createdAt: row.createdAt,
      error: row.error,
      ...(row.failureCategory ? { failureCategory: row.failureCategory } : {}),
    }
  }
  return {
    kind: 'person',
    createdAt: row.createdAt,
    ...(row.native ? { native: true } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.failureCategory ? { failureCategory: row.failureCategory } : {}),
  }
}

type BotChatFlowSnapshot = {
  enabled: boolean
  state: CoordinatorChatState
  session: { lastErrorAt?: Date | null; failureCategory?: string | null }
  waiting: readonly { kind: string; tier: string | null; wakeAttempts: number; wakeLeaseUntil: Date | null; wakeLastError: string | null; createdAt: Date }[]
  now: Date
  lastMessage?: LastMessage
  latestTurn: BotChatLatestTurn | null
}

/** Shared Warp Factory projection across chatVersionState, chatView, and chatUpdate tails. */
export function botChatFactoryFlow(input: BotChatFlowSnapshot): ThreadFactoryFlow | undefined {
  // coordinatorChatState derives wake errors from waiting only when state.working is false;
  // when state.working is true (including disabled bots), state.error always comes from session.lastError.
  const failed = input.state.error !== null && !input.state.working
    ? failedWaitingEvent(input.waiting, input.now, input.lastMessage)
    : undefined
  const errorFromSession = !failed || Boolean(input.state.cause)
  const errorSince = errorFromSession
    ? input.session.lastErrorAt ?? failed?.createdAt ?? input.latestTurn?.createdAt ?? null
    : failed.createdAt
  const failureCategory = errorFromSession
    ? input.state.failureDetails?.category ?? input.session.failureCategory ?? null
    : null
  return publicBotChatTurn({
    enabled: input.enabled,
    state: input.state,
    latestTurn: input.latestTurn,
    errorSince,
    failureCategory,
  })
}

export async function chatPrefix(userId: string, botId: string, through: number) {
  const rows = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message })
    .from(coordinatorMessages).where(and(messagesOf(userId, botId), sql`${coordinatorMessages.position} <= ${through}`)).orderBy(desc(coordinatorMessages.position)).limit(200).as('chat_prefix')
  const hash = sql<string>`md5(coalesce(string_agg(${rows.id}::text || ':' || md5(${rows.message}::text), ',' order by ${rows.position}), ''))`
  const [result] = await db.select({ hash }).from(rows)
  return chatProjectionHash(result.hash)
}

function storedDigest(row: { id: SQLWrapper; message: SQLWrapper; position: SQLWrapper }) {
  return sql<string>`md5(coalesce(string_agg(${row.id}::text || ':' || md5(${row.message}::text), ',' order by ${row.position}), ''))`
}

// A tail read still validates the same latest message window as the compact
// poll. Inline this scalar in the transcript statement so an inbox claim
// cannot split the version from the messages it describes.
export function storedChatDigest(userId: string, botId: string, limit: number) {
  const latest = db.select({ id: coordinatorMessages.id, position: coordinatorMessages.position, message: coordinatorMessages.message })
    .from(coordinatorMessages).where(messagesOf(userId, botId)).orderBy(desc(coordinatorMessages.position)).limit(limit).as('version_messages')
  return sql<string>`(select ${storedDigest(latest)} from ${latest})`
}

export function chatSnapshotVersion(limit: number, hash: string, failureVersion: string | null,
  waiting: readonly { id: string; payloadVersion: string }[], flow?: ThreadFactoryFlow) {
  return chatProjectionHash(`${limit}|${hash}|${failureVersion ?? ''}|${waiting.map(event => `${event.id}:${event.payloadVersion}`).join(',')}|${JSON.stringify(flow ?? null)}`)
}

/** What a chat poll needs to know without reading the conversation: its version and live state. */
interface ChatVersionRecord {
  /** Changes whenever the chat's stored messages (the latest `limit`), waiting inbox, or live factoryFlow change. */
  version: string
  cursor: number
  streamRunId?: string
  working: boolean
  error: string | null
  cause?: string
  factoryFlow?: ThreadFactoryFlow
}

/**
 * The chat's version, computed in the database from the same latest `limit`
 * messages `chatView` shows (a hash of each message), plus its waiting inbox
 * and state. Only a few dozen bytes leave the database, where `chatView`
 * sends the messages themselves.
 */
export async function chatVersion(userId: string, limit = 200, botId: string, options: { enabled?: boolean } = {}): Promise<ChatVersionRecord> {
  const { expiries: _expiries, observedAt: _observedAt, ...version } = await chatVersionState(userId, limit, botId, options)
  return version
}

export async function chatVersionState(
  userId: string,
  limit = 200,
  botId: string,
  options: { enabled?: boolean } = {},
): Promise<ChatVersionRecord & { expiries: Date[]; observedAt: number }> {
  await chatReader(userId, botId)
  const enabled = options.enabled ?? true
  const sessionRead = db.select({
    leaseHolder: coordinatorSessions.leaseHolder,
    leaseUntil: coordinatorSessions.leaseUntil,
    lastError: coordinatorSessions.lastError,
    lastErrorAt: coordinatorSessions.lastErrorAt,
    failureVersion: sql<string>`md5(coalesce(${coordinatorSessions.lastFailure}::text, ''))`.as('failureVersion'),
    failureCategory: sql<string | null>`nullif(${coordinatorSessions.lastFailure}->>'category', '')`.as('failureCategory'),
  }).from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1).as('chat_session')
  const latest = db.select({
    id: coordinatorMessages.id,
    position: coordinatorMessages.position,
    message: coordinatorMessages.message,
    createdAt: coordinatorMessages.createdAt,
    turnKind: latestBotTurnKindSql(coordinatorMessages.message).as('turnKind'),
  }).from(coordinatorMessages).where(messagesOf(userId, botId)).orderBy(desc(coordinatorMessages.position)).limit(limit).as('latest')
  const latestTurnJson = latestTurnJsonSql({
    kind: latest.turnKind,
    createdAt: latest.createdAt,
    stopped: jsonbFlagIsTrue(latest.message, 'mikkaStopped'),
    native: jsonbFlagIsTrue(latest.message, 'mikkaEveAccepted'),
    error: sql`nullif(${latest.message}->>'mikkaFailure', '')`,
    failureCategory: sql`nullif(${latest.message}#>>'{mikkaFailureDetails,category}', '')`,
  })
  const storedRead = db.select({
    last: sql<number>`coalesce(max(${latest.position}), 0)::int`.as('last'),
    hash: storedDigest(latest).as('hash'),
    role: sql<string | null>`(array_agg(${latest.message}->>'role' order by ${latest.position} desc))[1]`.as('role'),
    streamId: sql<string | null>`(array_agg(${latest.message}->>'mikkaStreamId' order by ${latest.position} desc))[1]`.as('streamId'),
    createdAt: sql<string | null>`(array_agg(${latest.createdAt} order by ${latest.position} desc))[1]`.as('createdAt'),
    latestTurn: sql<LatestBotTurnRow | null>`(array_agg(${latestTurnJson} order by ${latest.position} desc) filter (where ${latest.turnKind} is not null))[1]`.as('latestTurn'),
  }).from(latest).as('chat_stored')
  const waitingRead = db.select({
    id: coordinatorEvents.id,
    payloadVersion: sql<string>`md5(${coordinatorEvents.payload}::text)`.as('payloadVersion'),
    kind: coordinatorEvents.kind,
    tier: coordinatorEvents.tier,
    wakeAttempts: coordinatorEvents.wakeAttempts,
    wakeLeaseUntil: coordinatorEvents.wakeLeaseUntil,
    wakeLastError: coordinatorEvents.wakeLastError,
    pendingPerson: sql<boolean>`${coordinatorEvents.kind} = 'user_message'
      and ${jsonbFlagIsNotTrue(coordinatorEvents.payload, 'postedToChat')}
      and coalesce(${coordinatorEvents.payload}->>'source', '') != 'coordinator_welcome'
      and (coalesce(${coordinatorEvents.payload}->>'source', '') = 'person'
        or coalesce(${coordinatorEvents.payload}->>'text', '') not like ${`${COORDINATOR_WELCOME_MARK}%`})`.as('pendingPerson'),
    createdAt: coordinatorEvents.createdAt,
  }).from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt)))
    .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH).as('chat_waiting')
  type WaitingRow = Pick<typeof coordinatorEvents.$inferSelect, 'id' | 'kind' | 'tier' | 'wakeAttempts' | 'wakeLastError'> & { payloadVersion: string; pendingPerson?: boolean; wakeLeaseUntil: string | null; createdAt: string }
  const [snapshot] = await db.select({
    nativePending: nativePendingForChat(userId, botId),
    leaseHolder: sessionRead.leaseHolder,
    leaseUntil: sessionRead.leaseUntil,
    lastError: sessionRead.lastError,
    lastErrorAt: sessionRead.lastErrorAt,
    failureVersion: sessionRead.failureVersion,
    failureCategory: sessionRead.failureCategory,
    stored: { last: storedRead.last, hash: storedRead.hash, role: storedRead.role, streamId: storedRead.streamId, createdAt: storedRead.createdAt, latestTurn: storedRead.latestTurn },
    waiting: sql<WaitingRow[]>`coalesce((select jsonb_agg(to_jsonb(${sql.identifier('chat_waiting')}) order by ${waitingRead.createdAt}) from ${waitingRead}), '[]'::jsonb)`,
  }).from(storedRead).leftJoin(sessionRead, sql`true`)
  const { stored } = snapshot
  const waiting = snapshot.waiting.map(event => ({ ...event, createdAt: new Date(event.createdAt), wakeLeaseUntil: event.wakeLeaseUntil ? new Date(event.wakeLeaseUntil) : null }))
  const lastMessage = stored.role ? { role: stored.role, ...(stored.streamId ? { streamId: stored.streamId } : {}), ...(stored.createdAt ? { createdAt: new Date(stored.createdAt) } : {}) } : undefined
  const now = new Date()
  const active = coordinatorLeaseActive(snapshot, now)
  const state = coordinatorChatState(snapshot, waiting, now, lastMessage)
  const lastPending = waiting.findLast(event => event.pendingPerson)
  const latestTurn: BotChatLatestTurn | null = lastPending
    ? { kind: 'person', createdAt: lastPending.createdAt, pending: true }
    : parseLatestBotTurn(stored.latestTurn)
  const factoryFlow = botChatFactoryFlow({ enabled, state, session: snapshot, waiting, now, lastMessage, latestTurn })
  return {
    version: chatSnapshotVersion(limit, stored.hash, snapshot.failureVersion, waiting, factoryFlow),
    cursor: stored.last,
    ...(active && snapshot.leaseHolder?.startsWith('wrun_') ? { streamRunId: snapshot.leaseHolder } : {}),
    ...state,
    working: enabled && state.working,
    ...(factoryFlow ? { factoryFlow } : {}),
    expiries: [
      ...(active && snapshot.leaseUntil ? [snapshot.leaseUntil] : []),
      ...waiting.flatMap(event => event.tier !== 'background' && event.kind !== 'matter_handoff' && event.wakeAttempts === 1 && event.wakeLeaseUntil && event.wakeLeaseUntil > now ? [event.wakeLeaseUntil] : []),
    ],
    observedAt: now.getTime(),
  }
}
