// MIK-8 read positions (`conversation_reads`). Kept free of `server-only` and
// of the app's db singleton so the node:test suite can run it against
// dev-local with a plain pg Pool; the route passes the app pool.
//
// Contract (GET/POST /api/conversations/:id/read → ConversationRead):
// - 401 not signed in; 403 Origin present and its host differs from the
//   request host (first x-forwarded-host value, else Host; a missing Origin
//   is allowed: same-origin GETs and some beacons omit it);
//   404 unknown conversation or not a member; 422 messageId missing, malformed,
//   not found, or in another conversation.
// - messageId is a coordinator_messages.id (uuid) or a numeric position
//   string (what PR #68's frontend sends: String(position)). Either way the
//   stored and returned lastReadMessageId is the uuid.
// - Forward-only: an older position is ignored and the current state returned.
// - unreadCount: Coordinator replies after lastReadPosition, counted the way
//   the chat shows them (consecutive assistant rows, with tool rows between
//   them, are one reply; see chatItems). The person's own messages and events
//   never count.

export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>
}

export interface ConversationRead {
  lastReadMessageId: string | null
  lastReadPosition: number | null
  unreadCount: number
}

export type ReadResult = { status: 200; body: ConversationRead } | { status: 401 | 403 | 404 | 422; body: { error: string } }

const COORDINATOR_CONVERSATION = 'coordinator'
/** A bot's chat: `bot:<bots.id>`. Every bot chats on the Coordinator harness, in its own rows (`botId`). */
const BOT_CONVERSATION = /^bot:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POSITION = /^[1-9]\d{0,9}$/

/** The owner whose coordinator_messages back `conversationId`, or null when `userId` is not a member. */
function conversationOwner(conversationId: string, userId: string): string | null {
  // The person's own Coordinator chat or one of their bots' (checked in
  // handleRead). Group chats (MIK-11) will add a membership lookup here.
  return conversationId === COORDINATOR_CONVERSATION || BOT_CONVERSATION.test(conversationId) ? userId : null
}

/** The bot a conversation id names; null for the Coordinator. */
function conversationBot(conversationId: string): string | null {
  return BOT_CONVERSATION.exec(conversationId)?.[1].toLowerCase() ?? null
}

/** The host the browser addressed: the first x-forwarded-host value when a proxy set one, else Host. */
export function requestHost(forwardedHost: string | null, host: string | null): string | null {
  return forwardedHost?.split(',')[0]?.trim() || host?.trim() || null
}

/** Origin check: allowed when absent; otherwise its host must equal the request host. */
export function originAllowed(origin: string | null, host: string | null): boolean {
  if (!origin) return true
  if (!host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Resolves a messageId (uuid or position string) to a persisted message in the owner's conversation. */
export async function resolveMessage(q: Queryable, ownerId: string, messageId: unknown, botId: string | null = null): Promise<{ id: string; position: number } | null> {
  if (typeof messageId !== 'string') return null
  const where = UUID.test(messageId) ? 'id = $2::uuid' : POSITION.test(messageId) && Number(messageId) <= 2_147_483_647 ? 'position = $2::int' : null
  if (!where) return null
  const { rows } = await q.query<{ id: string; position: number }>(`select id::text as id, position from coordinator_messages where "userId" = $1 and "botId" is not distinct from $3::uuid and ${where} limit 1`, [ownerId, messageId, botId])
  return rows[0] ? { id: rows[0].id, position: Number(rows[0].position) } : null
}

async function unreadCount(q: Queryable, ownerId: string, after: number, botId: string | null): Promise<number> {
  const { rows } = await q.query<{ n: string }>(`
    select count(*)::text as n from (
      select position, role, lag(role) over (order by position) as prev
      from (select position, message->>'role' as role from coordinator_messages
            where "userId" = $1 and "botId" is not distinct from $3::uuid and message->>'role' in ('user', 'assistant')) m
    ) t
    where role = 'assistant' and prev is distinct from 'assistant' and position > $2`, [ownerId, after, botId])
  return Number(rows[0]?.n ?? 0)
}

async function current(q: Queryable, userId: string, conversationId: string, ownerId: string, botId: string | null): Promise<ConversationRead> {
  const { rows } = await q.query<{ lastReadPosition: number; lastReadMessageId: string | null }>(
    `select "lastReadPosition", "lastReadMessageId" from conversation_reads
      where "userId"=$1 and ("conversationId"=$2 or
        ("conversationId"='coordinator' and exists (select 1 from coordinator_messages m
          where m.id::text=conversation_reads."lastReadMessageId" and m."userId"=$1 and m."botId"=$3::uuid)))
      order by "lastReadPosition" desc limit 1`, [userId, conversationId, botId])
  const row = rows[0]
  const position = row ? Number(row.lastReadPosition) : null
  return { lastReadMessageId: row?.lastReadMessageId ?? null, lastReadPosition: position, unreadCount: await unreadCount(q, ownerId, position ?? 0, botId) }
}

/**
 * Forward-only upsert in one statement: the position only rises, and the
 * message id and updatedAt change only when it does.
 */
export async function markRead(q: Queryable, userId: string, conversationId: string, ownerId: string, messageId: string, position: number, botId: string | null = conversationBot(conversationId)): Promise<ConversationRead> {
  const { rows } = await q.query(`
    insert into conversation_reads as r ("userId", "conversationId", "lastReadPosition", "lastReadMessageId", "updatedAt")
    values ($1, $2, $3, $4, now())
    on conflict ("userId", "conversationId") do update set
      "lastReadPosition" = excluded."lastReadPosition",
      "lastReadMessageId" = excluded."lastReadMessageId",
      "updatedAt" = now()
    where excluded."lastReadPosition" > r."lastReadPosition"
    returning 1`, [userId, conversationId, position, messageId])
  if (botId) {
    const cleared = await q.query('UPDATE chat_preferences SET "markedUnread"=false, "updatedAt"=now() WHERE "userId"=$1 AND "chatKey"=$2 AND "markedUnread" RETURNING 1', [userId, botId])
    if (rows.length || cleared.rows.length) await (await import('./live/lists')).ownerListChanged(q, userId, ['bot_chat_list'])
  }
  return current(q, userId, conversationId, ownerId, botId)
}

export interface ReadRequest {
  method: 'GET' | 'POST'
  userId: string | null
  conversationId: string
  origin: string | null
  /** The request host; see requestHost. */
  host: string | null
  /** Raw POST body text; parsed as JSON whatever the Content-Type (sendBeacon sends text/plain). */
  body?: string
  /** Resolves the person's Coordinator bot (coordinator_bots), whose rows back the `coordinator`
   * conversation; called only once the request is authorized. Without it that conversation reads the chat with no bot. */
  coordinatorBot?: () => Promise<string | null>
}

/** The whole route, minus Next: status codes in the order 401, 403, 404, 422. */
export async function handleRead(q: Queryable, request: ReadRequest): Promise<ReadResult> {
  if (!request.userId) return { status: 401, body: { error: 'authRequired' } }
  if (!originAllowed(request.origin, request.host)) return { status: 403, body: { error: 'originNotAllowed' } }
  const ownerId = conversationOwner(request.conversationId, request.userId)
  if (!ownerId) return { status: 404, body: { error: 'conversationNotFound' } }
  const botId = conversationBot(request.conversationId) ?? (request.conversationId === COORDINATOR_CONVERSATION && request.coordinatorBot ? await request.coordinatorBot() : null)
  if (botId && !(await q.query('select 1 from bots where id = $1::uuid and "ownerId" = $2', [botId, ownerId])).rows.length) return { status: 404, body: { error: 'conversationNotFound' } }
  // The Coordinator alias resolves to a different bot in each workspace.
  const key = botId ? `bot:${botId}` : request.conversationId
  if (request.method === 'GET') return { status: 200, body: await current(q, request.userId, key, ownerId, botId) }
  let messageId: unknown
  try {
    messageId = (JSON.parse(request.body ?? '') as { messageId?: unknown } | null)?.messageId
  } catch {
    messageId = undefined
  }
  const message = await resolveMessage(q, ownerId, messageId, botId)
  if (!message) return { status: 422, body: { error: 'messageNotFound' } }
  return { status: 200, body: await markRead(q, request.userId, key, ownerId, message.id, message.position, botId) }
}

/** Read every visible bot's own chat without one request per sidebar row. As
 * in unreadCount, consecutive assistant rows count as one reply. A legacy
 * Coordinator cursor belongs only to the bot that actually owns its message. */
export async function botUnreadCounts(q: Queryable, userId: string, botIds: string[]) {
  return (await botReadState(q, userId, botIds)).counts
}

/** A bot's own 置顶 / 通知 / 隐藏 (lib/chat-preferences.ts), for the bot list. */
export type BotChatPreference = { pinned: boolean; muted: boolean; hidden: boolean; pinOrder: number | null }

/**
 * Each bot's unread count and, in the same read, the person's own preferences for the bots that have any
 * (the bot list's one poll, tests/request-query-count.db.test.ts and tests/bot-summary-bytes.db.test.ts).
 */
export async function botReadState(q: Queryable, userId: string, botIds: string[]) {
  const preferences = new Map<string, BotChatPreference>()
  if (!botIds.length) return { counts: new Map<string, number>(), preferences }
  const { rows: [row] } = await q.query<{ counts: (number | null)[]; prefs: Record<string, string> | null }>(`
    with visible as (
      select b.id, requested.ordinality, greatest(coalesce(r."lastReadPosition",0), coalesce(old_message.position,0)) as cursor,
        coalesce(p."markedUnread",false) as marked,
        case when p."chatKey" is null then null else concat(p.pinned::int, p.muted::int, p.hidden::int, p."pinOrder") end as pref
      from unnest($2::uuid[]) with ordinality requested(id,ordinality)
      left join bots b on b.id=requested.id and b."ownerId"=$1
      left join conversation_reads r on r."userId"=$1 and r."conversationId"='bot:' || b.id::text
      left join conversation_reads old on old."userId"=$1 and old."conversationId"='coordinator'
      left join coordinator_messages old_message on old_message.id::text=old."lastReadMessageId"
        and old_message."userId"=$1 and old_message."botId"=b.id
      left join chat_preferences p on p."userId"=$1 and p."chatKey"=b.id::text
    ), totals as (
      select v.ordinality, case when v.id is not null then greatest(v.marked::integer,
        count(*) filter (where m.role='assistant' and m.prev is distinct from 'assistant' and m.position>v.cursor)::int) end as count
      from visible v left join lateral (
        select position, message->>'role' as role, lag(message->>'role') over (order by position) as prev
        from coordinator_messages where "userId"=$1 and "botId"=v.id and message->>'role' in ('user','assistant')
      ) m on true group by v.ordinality,v.id,v.marked
    ) select array_agg(count order by ordinality) as counts,
      (select jsonb_object_agg(id, pref) from visible where pref is not null) as prefs from totals`, [userId, botIds])
  // The caller already has the ordered IDs. Return one count per requested
  // slot from PostgreSQL, without transferring every UUID a second time.
  const counts = new Map(row.counts.flatMap((count, index) => count === null ? [] : [[botIds[index], count] as const]))
  // A preference is pinned, muted and hidden as 0 or 1, then the pin order: only bots the person changed are sent.
  for (const [id, pref] of Object.entries(row.prefs ?? {}))
    preferences.set(id, { pinned: pref[0] === '1', muted: pref[1] === '1', hidden: pref[2] === '1', pinOrder: pref.length > 3 ? Number(pref.slice(3)) : null })
  return { counts, preferences }
}
