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

interface ConversationRead {
  lastReadMessageId: string | null
  lastReadPosition: number | null
  unreadCount: number
}

export type ReadResult = { status: 200; body: ConversationRead } | { status: 401 | 403 | 404 | 422; body: { error: string } }

/** A bot's chat: `bot:<bots.id>`. Every bot chats on the Coordinator harness, in its own rows (`botId`). */
const BOT_CONVERSATION = /^bot:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const POSITION = /^[1-9]\d{0,9}$/

/** The host the browser addressed: the first x-forwarded-host value when a proxy set one, else Host. */
export function requestHost(forwardedHost: string | null, host: string | null): string | null {
  return forwardedHost?.split(',')[0]?.trim() || host?.trim() || null
}

/** Origin check: allowed when absent; otherwise its host must equal the request host. */
export function originAllowed(origin: string | null, host: string | null): boolean {
  if (!origin) return true
  if (!host) return false
  return URL.parse(origin)?.host === host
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

async function current(q: Queryable, userId: string, conversationId: string, botId: string | null): Promise<ConversationRead> {
  const { rows } = await q.query<{ lastReadPosition: number; lastReadMessageId: string | null }>(
    `select "lastReadPosition", "lastReadMessageId" from conversation_reads
      where "userId"=$1 and ("conversationId"=$2 or
        ("conversationId"='coordinator' and exists (select 1 from coordinator_messages m
          where m.id::text=conversation_reads."lastReadMessageId" and m."userId"=$1 and m."botId"=$3::uuid)))
      order by "lastReadPosition" desc limit 1`, [userId, conversationId, botId])
  const row = rows[0]
  const position = row ? Number(row.lastReadPosition) : null
  return { lastReadMessageId: row?.lastReadMessageId ?? null, lastReadPosition: position, unreadCount: await unreadCount(q, userId, position ?? 0, botId) }
}

/**
 * Forward-only upsert in one statement: the position only rises, and the
 * message id and updatedAt change only when it does.
 */
async function markRead(q: Queryable, userId: string, conversationId: string, botId: string | null, message: { id: string; position: number }) {
  const { rows } = await q.query(`
    insert into conversation_reads as r ("userId", "conversationId", "lastReadPosition", "lastReadMessageId", "updatedAt")
    values ($1, $2, $3, $4, now())
    on conflict ("userId", "conversationId") do update set
      "lastReadPosition" = excluded."lastReadPosition",
      "lastReadMessageId" = excluded."lastReadMessageId",
      "updatedAt" = now()
    where excluded."lastReadPosition" > r."lastReadPosition"
    returning 1`, [userId, conversationId, message.position, message.id])
  if (botId) {
    const cleared = await q.query('UPDATE chat_preferences SET "markedUnread"=false, "updatedAt"=now() WHERE "userId"=$1 AND "chatKey"=$2 AND "markedUnread" RETURNING 1', [userId, botId])
    if (rows.length || cleared.rows.length) await (await import('./live/lists')).ownerListChanged(q, userId, ['bot_chat_list'])
  }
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
  const { userId, conversationId } = request
  if (!userId) return { status: 401, body: { error: 'authRequired' } }
  if (!originAllowed(request.origin, request.host)) return { status: 403, body: { error: 'originNotAllowed' } }
  // The Coordinator alias can name a workspace bot or the legacy bot-less chat.
  const botId = conversationId === 'coordinator'
    ? await request.coordinatorBot?.() ?? null
    : BOT_CONVERSATION.exec(conversationId)?.[1].toLowerCase()
  if (botId === undefined || (botId && !(await q.query('select 1 from bots where id = $1::uuid and "ownerId" = $2', [botId, userId])).rows.length)) {
    return { status: 404, body: { error: 'conversationNotFound' } }
  }
  const key = botId ? `bot:${botId}` : conversationId
  if (request.method !== 'GET') {
    let messageId: unknown
    try {
      messageId = (JSON.parse(request.body ?? '') as { messageId?: unknown } | null)?.messageId
    } catch {
      messageId = undefined
    }
    const message = await resolveMessage(q, userId, messageId, botId)
    if (!message) return { status: 422, body: { error: 'messageNotFound' } }
    await markRead(q, userId, key, botId, message)
  }
  return { status: 200, body: await current(q, userId, key, botId) }
}
