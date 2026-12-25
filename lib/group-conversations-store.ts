import { ChatFileError } from '@/lib/chat-attachments/extract'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { isDeepStrictEqual } from 'node:util'
import { acknowledgeGroupReads } from './group-read-receipts'
import { connectForCommitEffects } from './db/commit-effects'
import { groupSubmissionMessageId } from './group-submission'
import { WORKSPACE_BOT_MODELS } from './bot-models'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { enqueueGroupTurn, GROUP_TURN_STOPPED, stopGroupTurns } from './coordinator/group-turns'
import { groupBotFaces, groupParticipants, groupParticipantsMany, type GroupParticipant } from './group-participants'
import { groupListChanged, groupListReadChanged } from './live/lists'
import { groupChatChanged } from './live/groups'
import { factoryEventId } from './factory/event-id'

const member = z.object({ memberType: z.enum(['user', 'agent', 'bot']), memberId: z.string().min(1).max(256) }).strict()
const create = z.object({ purpose: z.literal('conversation').optional(), workspaceId: z.uuid(), title: z.string().trim().min(1).max(200), members: z.array(member).max(100).default([]), leadAgentId: z.uuid().nullable().optional(), leadBotId: z.uuid().nullable().optional(), model: z.enum(WORKSPACE_BOT_MODELS).nullable().optional(), deviceId: z.uuid().nullable().optional() }).strict().refine(input => !input.leadAgentId || !input.leadBotId)
const configure = z.union([z.object({ leadAgentId: z.uuid().nullable() }).strict(), z.object({ leadBotId: z.uuid().nullable() }).strict()])
const message = z.object({ requestId: z.uuid().optional(), expectedOwnerId: z.string().min(1).max(256).optional(), expectedWorkspaceId: z.uuid().optional(), body: z.string().trim().min(1).max(32000), mentions: z.array(member).max(100).default([]), replyToId: z.uuid().nullable().optional() }).strict()
const read = z.object({ messageId: z.string().min(1).max(64).nullable(), readRevision: z.number().int().min(0).max(2147483647).optional() }).strict()
export type Member = z.infer<typeof member>
export type Directory = (workspaceId: string, userId: string, members: Member[]) => Promise<boolean>
export type GroupRequest = { userId: string | null; method: 'GET' | 'POST' | 'DELETE' | 'PATCH'; resource: 'conversations' | 'messages' | 'members' | 'read' | 'links' | 'stop'; id?: string; origin: string | null; host: string; body?: string; idempotencyKey?: string; before?: string | null; after?: string | null; limit?: string | null; workspaceId?: string | null }
class Failure extends Error { constructor(readonly status: number) { super(String(status)) } }
const fail = (status: number): never => { throw new Failure(status) }
function parse<T>(schema: z.ZodType<T>, body?: string): T {
  let data: unknown
  try { data = JSON.parse(body ?? '') } catch { return fail(422) }
  const result = schema.safeParse(data)
  if (!result.success) return fail(422)
  return result.data
}
function decimal(value: string | null | undefined, fallback: string) {
  const result = value ?? fallback
  if (!/^[1-9][0-9]*$/.test(result) || BigInt(result) > BigInt("9223372036854775807")) return fail(422)
  return result
}
type GroupRow = {
  id: string
  workspaceId: string
  createdBy: string
  creationPurpose?: string | null
  leadAgentId?: string | null
  leadBotId?: string | null
  role: string
}

type GroupTx = {
  client: PoolClient
  q: PoolClient['query']
  directory: Directory
  req: GroupRequest
  userId: string
  queueAgents: boolean
}

type GroupResponse = { status: number; body: unknown }

async function createGroupConversation({ client, q, directory, req, userId, queueAgents }: GroupTx): Promise<GroupResponse> {
  const input = parse(create, req.body)
  if (input.purpose && (!input.members.length || input.members.some(m => m.memberType !== 'bot') || !input.leadBotId)) return fail(422)
  if (!await directory(input.workspaceId, userId, input.members)) return fail(404)
  if (input.leadAgentId && (!queueAgents || !input.members.some(m => m.memberType === 'agent' && m.memberId === input.leadAgentId))) return fail(422)
  if (input.leadBotId && (!queueAgents || !input.members.some(m => m.memberType === 'bot' && m.memberId === input.leadBotId))) return fail(422)
  // A pinned device has to be one of this person's live machines: answer 404 instead of a foreign-key 500.
  if (input.deviceId) {
    const { rows } = await q('SELECT 1 FROM devices WHERE id=$1 AND "ownerId"=$2 AND "removedAt" IS NULL', [input.deviceId, userId])
    if (!rows.length) return fail(404)
  }
  const id = randomUUID()
  await q('INSERT INTO conversations (id,"workspaceId",kind,title,"createdBy",model,"deviceId") VALUES ($1,$2,\'group\',$3,$4,$5,$6)', [id, input.workspaceId, input.title, userId, input.model ?? null, input.deviceId ?? null])
  await q('INSERT INTO conversation_members ("conversationId","memberType","memberId",role) VALUES ($1,\'user\',$2,\'owner\')', [id, userId])
  if (input.purpose) await q('UPDATE conversations SET "creationPurpose"=$2 WHERE id=$1', [id, input.purpose])
  for (const m of input.members) await q('INSERT INTO conversation_members ("conversationId","memberType","memberId",role) VALUES ($1,$2,$3,\'member\') ON CONFLICT DO NOTHING', [id, m.memberType, m.memberId])
  if (queueAgents && input.leadAgentId) await q('UPDATE conversations SET "leadAgentId"=$2 WHERE id=$1', [id, input.leadAgentId])
  if (queueAgents && input.leadBotId) await q('UPDATE conversations SET "leadBotId"=$2 WHERE id=$1', [id, input.leadBotId])
  await groupListChanged(client, id)
  return { status: 201, body: { id, title: input.title, model: input.model ?? null, deviceId: input.deviceId ?? null, ...(queueAgents ? { leadAgentId: input.leadAgentId ?? null, leadBotId: input.leadBotId ?? null } : {}) } }
}

async function listGroupConversations({ client, q, directory, req, userId }: GroupTx): Promise<GroupResponse> {
  if (req.workspaceId && (!z.uuid().safeParse(req.workspaceId).success || !await directory(req.workspaceId, userId, []))) return fail(404)
  const { rows } = await q(`SELECT c.*, last.message AS "lastMessage", COALESCE(r."lastReadPosition",0)::text AS "lastReadPosition", coalesce(pref."markedUnread",false) as "markedUnread", coalesce(pref.pinned,false) AS pinned, coalesce(pref.hidden,false) AS hidden, pref."pinOrder",
    (SELECT count(*)::text FROM conversation_messages m WHERE m."conversationId"=c.id
      AND m.position > COALESCE(r."lastReadPosition",0) AND NOT (m."authorType"='user' AND m."authorId"=$1)) AS "unreadCount"
    FROM conversations c JOIN conversation_members cm ON cm."conversationId"=c.id AND cm."memberType"='user' AND cm."memberId"=$1 AND cm."leftAt" IS NULL
    LEFT JOIN conversation_reads r ON r."conversationId"=c.id::text AND r."userId"=$1
    LEFT JOIN chat_preferences pref ON pref."userId"=$1 AND pref."chatKey"=c.id::text
    LEFT JOIN LATERAL (SELECT to_jsonb(m) || jsonb_build_object('position', m.position::text) AS message FROM conversation_messages m WHERE m."conversationId"=c.id ORDER BY position DESC LIMIT 1) last ON true
    WHERE c.kind='group' AND (c."creationPurpose"<>'conversation' OR c."createdBy"=$1)
      AND ($2::uuid IS NULL OR c."workspaceId"=$2) ORDER BY c."createdAt" DESC,c.id DESC`, [userId, req.workspaceId ?? null])
  const accessible = []
  for (const row of rows) if (await directory(row.workspaceId, userId, [])) accessible.push(row)
  // Each group's Bot faces, so the chat list draws the group's avatar as its page does (R-36).
  const faces = await groupBotFaces(client, accessible)
  for (const row of accessible) row.bots = faces.get(row.id) ?? []
  return { status: 200, body: { conversations: accessible, viewerId: userId, workspaceId: req.workspaceId ?? null } }
}

async function getLinkedDmMessages({ client, q, req }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  const { rows: [link] } = await q(`SELECT l."linkedConversationId",l."firstPosition"::text,l."lastPosition"::text,l."messageCount"::text
    FROM conversation_links l JOIN conversations dm ON dm.id=l."linkedConversationId"
    WHERE l.id=$1 AND l."sourceConversationId"=$2 AND dm.kind='agent_dm' AND dm."workspaceId"=$3 AND dm."createdBy"=$4
    FOR SHARE OF l,dm`, [req.id, group.id, group.workspaceId, group.createdBy])
  if (!link) return fail(404)
  const participants = await groupParticipants(client, link.linkedConversationId, group.createdBy, group.workspaceId)
  if (participants.length !== 2) return fail(404)
  const before = req.before == null ? null : decimal(req.before, '')
  const limit = Number(decimal(req.limit, '50'))
  if (limit > 100) return fail(422)
  const { rows } = await q(`SELECT id,position::text,body,"authorId","authorType","createdAt" FROM conversation_messages
    WHERE "conversationId"=$1 AND position BETWEEN $2::bigint AND $3::bigint
      AND ($4::bigint IS NULL OR position<$4) AND ("authorType" || ':' || "authorId")=ANY($5::text[])
    ORDER BY position DESC LIMIT $6`, [link.linkedConversationId, link.firstPosition, link.lastPosition, before, participants.map(m => `${m.memberType ?? 'agent'}:${m.id}`), limit + 1])
  const messages = rows.slice(0, limit).map(m => ({ id: m.id, position: m.position, body: m.body, createdAt: m.createdAt, author: participants.find(p => p.id === m.authorId && (p.memberType ?? 'agent') === m.authorType)! }))
  return { status: 200, body: { linkId: req.id, sourceConversationId: group.id, firstPosition: link.firstPosition, lastPosition: link.lastPosition, messageCount: link.messageCount, participants, messages, nextBefore: rows.length > limit ? messages.at(-1)?.position : null } }
}

async function handleGroupRead({ client, q, req, userId }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  if (req.method === 'POST') {
    const input = parse(read, req.body)
    let messageId: string | null = null
    const named = group.creationPurpose === 'conversation'
    if (input.messageId === null) {
      if (!named || input.readRevision === undefined ||
        (await q('SELECT 1 FROM conversation_messages WHERE "conversationId"=$1 LIMIT 1', [group.id])).rowCount) return fail(422)
    } else {
      const byId = z.uuid().safeParse(input.messageId).success
      const value = byId ? input.messageId : decimal(input.messageId, '')
      const { rows: [selected] } = await q(`SELECT id,position FROM conversation_messages WHERE "conversationId"=$1 AND ${byId ? 'id=$2::uuid' : 'position=$2::bigint'}`, [req.id, value])
      if (!selected || BigInt(selected.position) > BigInt(2147483647)) return fail(422)
      messageId = selected.id
    }
    if (await acknowledgeGroupReads(client, userId, [group.id], { messageId, revision: named ? input.readRevision ?? 0 : undefined })) {
      await groupListReadChanged(client, group.id, userId)
    }
  }
  const { rows: [state] } = await q(`SELECT "lastReadPosition","lastReadMessageId" FROM conversation_reads WHERE "userId"=$1 AND "conversationId"=$2`, [userId, req.id])
  const { rows: [unread] } = await q(`SELECT count(*)::text AS n FROM conversation_messages WHERE "conversationId"=$1 AND position>$2 AND NOT ("authorType"='user' AND "authorId"=$3)`, [req.id, state?.lastReadPosition ?? 0, userId])
  return { status: 200, body: { lastReadMessageId: state?.lastReadMessageId ?? null, lastReadPosition: state ? Number(state.lastReadPosition) : null, unreadCount: Number(unread.n) } }
}

async function patchGroupLead({ client, q, directory, req, userId, queueAgents }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  if (group.role !== 'owner' || group.createdBy !== userId) return fail(403)
  if (!queueAgents) return fail(405)
  const input = parse(configure, req.body)
  const bot = 'leadBotId' in input, id = bot ? input.leadBotId : input.leadAgentId
  if (id) {
    const selected: Member = { memberType: bot ? 'bot' : 'agent', memberId: id }
    if (!await directory(group.workspaceId, group.createdBy, [selected])) return fail(422)
    const { rowCount } = await q(`SELECT 1 FROM conversation_members WHERE "conversationId"=$1 AND "memberType"=$2 AND "memberId"=$3 AND "leftAt" IS NULL`, [req.id, selected.memberType, id])
    if (!rowCount) return fail(422)
  }
  await q('UPDATE conversations SET "leadAgentId"=$2,"leadBotId"=$3 WHERE id=$1', [req.id, bot ? null : id, bot ? id : null])
  await groupListChanged(client, group.id)
  await groupChatChanged(client, group.id)
  return { status: 200, body: { id: req.id, leadAgentId: bot ? null : id, leadBotId: bot ? id : null } }
}

async function getGroupMessages({ client, q, req, userId, queueAgents }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  const before = req.before == null ? null : decimal(req.before, '')
  const after = before == null && req.after != null ? decimal(req.after, '') : null
  const limit = Number(decimal(req.limit, '50'))
  if (limit > 100) return fail(422)
  // The newest page carries the group key's revision, read before the page itself.
  // Best effort, in a savepoint: a missing revision only means the next push reads.
  const readRevision = before == null && group.creationPurpose === 'conversation'
    ? Number((await q('SELECT "unreadRevision" FROM conversation_reads WHERE "conversationId"=$1 AND "userId"=$2', [group.id, userId])).rows[0]?.unreadRevision ?? 0)
    : undefined
  let revision = 0
  if (before == null) {
    await q('SAVEPOINT live_revision')
    try { revision = Number((await q(`SELECT revision::text FROM live_revisions WHERE kind='group_chat' AND id=$1`, [req.id])).rows[0]?.revision ?? 0); await q('RELEASE SAVEPOINT live_revision') }
    catch { await q('ROLLBACK TO SAVEPOINT live_revision') }
  }
  // A poll that already has the latest message reads who is answering, not the page again.
  const tip = after == null ? null : (await q(`SELECT "lastPosition"::text AS position FROM conversations WHERE id=$1`, [req.id])).rows[0]
  const idle = after != null && tip != null && BigInt(tip.position) <= BigInt(after)
  let messages: { position: string }[] = []
  let more = false
  let appended = false
  const delta = !idle && after != null ? await q('SELECT * FROM conversation_messages WHERE "conversationId"=$1 AND position > $2::bigint ORDER BY position DESC LIMIT $3', [req.id, after, limit + 1]) : null
  if (idle) messages = []
  else if (delta && delta.rows.length <= limit) { messages = delta.rows; appended = true }
  else {
    const loaded = await q('SELECT * FROM conversation_messages WHERE "conversationId"=$1 AND ($2::bigint IS NULL OR position < $2) ORDER BY position DESC LIMIT $3', [req.id, before, limit + 1])
    more = loaded.rows.length > limit
    messages = loaded.rows.slice(0, limit)
  }
  // Read existing links only; this is not the private-exchange producer.
  // Links share their source message's page/cursor. They add no message
  // position or unread event, and never expose the private DM transcript.
  // A delta read (after=) emits every link anchored up to the tip: a new
  // exchange may anchor to a message the reader already has, and the
  // caller dedupes by linkId, so re-emitting older links stays cheap.
  const links = after != null && tip != null
    ? await q(`SELECT l.id AS "linkId",l."linkedConversationId",l."anchorPosition"::text,l."messageCount"::text AS count
      FROM conversation_links l JOIN conversations dm ON dm.id=l."linkedConversationId"
      WHERE l."sourceConversationId"=$1 AND l."anchorPosition"<=$2::bigint
        AND dm.kind='agent_dm' AND dm."workspaceId"=$4 AND dm."createdBy"=$3
      ORDER BY l."anchorPosition" DESC,l.id`, [group.id, tip.position, group.createdBy, group.workspaceId])
    : messages.length ? await q(`SELECT l.id AS "linkId",l."linkedConversationId",l."anchorPosition"::text,l."messageCount"::text AS count
      FROM conversation_links l JOIN conversations dm ON dm.id=l."linkedConversationId"
      WHERE l."sourceConversationId"=$1 AND l."anchorPosition"=ANY($2::bigint[])
        AND dm.kind='agent_dm' AND dm."workspaceId"=$4 AND dm."createdBy"=$3
      ORDER BY l."anchorPosition" DESC,l.id`, [group.id, messages.map(m => m.position), group.createdBy, group.workspaceId]) : { rows: [] }
  const exchanges: { type: 'agent_exchange'; linkId: string; anchorPosition: string; count: string; participants: GroupParticipant[] }[] = []
  const participantsByLink = await groupParticipantsMany(client, links.rows.map(link => link.linkedConversationId), group.createdBy, group.workspaceId)
  for (const link of links.rows) {
    const participants = participantsByLink.get(link.linkedConversationId) ?? []
    if (participants.length === 2) exchanges.push({ type: 'agent_exchange', linkId: link.linkId, anchorPosition: link.anchorPosition, count: link.count, participants })
  }
  const timeline = messages.flatMap(m => [
    { type: 'message', ...m },
    ...exchanges.filter(link => link.anchorPosition === m.position),
  ])
  // Exchanges anchored to messages outside this delta still ride the
  // response — otherwise a new link on an already-loaded message is fetched
  // but discarded. The reader dedupes by linkId and keys markers by anchor.
  if (after != null) {
    const anchored = new Set(messages.map(m => m.position))
    timeline.push(...exchanges.filter(link => !anchored.has(link.anchorPosition)))
  }
  const active = queueAgents ? await q(`SELECT "agentId","botId",status,"updatedAt" FROM group_turns WHERE "conversationId"=$1 AND status IN ('queued','running') ORDER BY "createdAt" LIMIT 1`, [req.id]) : { rows: [] }
  // Who is writing a reply now, each once, in the order they started (a chat's "X is typing").
  const answering = queueAgents ? (await q(`SELECT "memberType",id FROM (SELECT DISTINCT ON (coalesce("botId","agentId"))
      CASE WHEN "botId" IS NOT NULL THEN 'bot' ELSE 'agent' END AS "memberType", coalesce("botId","agentId")::text AS id, "createdAt"
      FROM group_turns WHERE "conversationId"=$1 AND status='running' AND coalesce("botId","agentId") IS NOT NULL
      ORDER BY coalesce("botId","agentId"), "createdAt") turns ORDER BY "createdAt", id`, [req.id])).rows : []
  const failed = queueAgents ? await q(`SELECT error FROM group_turns WHERE "conversationId"=$1 ORDER BY "createdAt" DESC,"messageId" DESC LIMIT 1`, [req.id]) : { rows: [] }
  return { status: 200, body: { messages, timeline, nextBefore: more ? messages.at(-1)?.position : null, agentStatus: active.rows[0] ?? null, answering,
    ...(readRevision !== undefined ? { readRevision } : {}),
    ...(idle ? { unchanged: true } : {}),
    ...(appended ? { appended: true } : {}),
    ...(revision > 0 ? { revision } : {}),
    ...(queueAgents ? { leadAgentId: group.leadAgentId ?? null, leadBotId: group.leadBotId ?? null, routingError: ['group_judgment_pending', 'group_lead_required'].includes(failed.rows[0]?.error) ? { code: 'group_judgment_pending' } : null, stopped: failed.rows[0]?.error === GROUP_TURN_STOPPED } : {}) } }
}

async function postGroupMessage({ client, q, directory, req, userId, queueAgents }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  const input = parse(message, req.body)
  if (input.expectedOwnerId && input.expectedOwnerId !== userId ||
    input.expectedWorkspaceId && input.expectedWorkspaceId !== group.workspaceId) return fail(403)
  const headerKey = req.idempotencyKey?.trim() || undefined
  const headerRequestId = headerKey
    ? (z.uuid().safeParse(headerKey).success ? headerKey.toLowerCase() : factoryEventId('group-message', `${userId}:${group.id}:${headerKey}`))
    : undefined
  if (headerRequestId && input.requestId && input.requestId.toLowerCase() !== headerRequestId) {
    return fail(409)
  }
  const effectiveRequestId = input.requestId ?? headerRequestId
  const id = effectiveRequestId ? await groupSubmissionMessageId(userId, group.id, effectiveRequestId) : randomUUID()
  if (effectiveRequestId) {
    // The existing conversation lock serializes simultaneous attempts. Membership is checked above on every replay.
    const { rows: [previous] } = await q(`SELECT * FROM conversation_messages WHERE id=$1 AND "conversationId"=$2 AND "authorType"='user' AND "authorId"=$3`, [id, group.id, userId])
    if (previous) {
      if (previous.body !== input.body || !isDeepStrictEqual(previous.mentions, input.mentions) ||
        previous.replyToId !== (input.replyToId ?? null)) return fail(409)
      return { status: 200, body: previous }
    }
  }
  if (splitChatFiles(input.body).files.length) {
    const { validateChatFiles } = await import('./chat-attachments/store')
    await validateChatFiles(userId, { kind: 'group', id: req.id! }, input.body, client)
  }
  // Group-selected agents belong to the creator, not necessarily this sender.
  // Caller membership was verified above; directory ownership plus current
  // group membership below still excludes arbitrary/private agent assignment.
  if (!await directory(group.workspaceId, queueAgents ? group.createdBy : userId, input.mentions)) return fail(422)
  for (const m of input.mentions) {
    const { rowCount } = await q('SELECT 1 FROM conversation_members WHERE "conversationId"=$1 AND "memberType"=$2 AND "memberId"=$3 AND "leftAt" IS NULL', [req.id, m.memberType, m.memberId])
    if (!rowCount) return fail(422)
  }
  if (input.replyToId) {
    const { rowCount } = await q('SELECT 1 FROM conversation_messages WHERE id=$1 AND "conversationId"=$2', [input.replyToId, req.id])
    if (!rowCount) return fail(422)
  }
  const { rows: positions } = await q('UPDATE conversations SET "lastPosition"="lastPosition"+1 WHERE id=$1 RETURNING "lastPosition"::text AS position', [req.id])
  const position = positions[0].position
  const { rows } = await q('INSERT INTO conversation_messages (id,"conversationId",position,"authorType","authorId",body,mentions,"replyToId") VALUES ($1,$2,$3,\'user\',$4,$5,$6,$7) RETURNING *', [id, req.id, position, userId, input.body, JSON.stringify(input.mentions), input.replyToId ?? null])
  await groupListChanged(client, group.id)
  await groupChatChanged(client, group.id)
  if (queueAgents) await enqueueGroupTurn(client, req.id!, id, userId)
  return { status: 201, body: rows[0] }
}

async function listGroupMembers({ client, q, directory }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  const participants = await groupParticipants(client, group.id, group.createdBy, group.workspaceId)
  // A person with no name is named by what stands before @ in their address (never the address itself).
  const users = (await q(`SELECT cm."memberId" AS id,COALESCE(NULLIF(btrim(u.name),''),split_part(u.email,'@',1)) AS name,u.image AS "avatarUrl",cm.role FROM conversation_members cm JOIN "user" u ON u.id=cm."memberId"
    WHERE cm."conversationId"=$1 AND cm."memberType"='user' AND cm."leftAt" IS NULL ORDER BY cm."joinedAt",cm."memberId"`, [group.id])).rows
  const visibleUsers = []
  for (const user of users) if (await directory(group.workspaceId, user.id, [])) visibleUsers.push({ ...user, memberType: 'user' })
  const leadOf = { agent: group.leadAgentId, bot: group.leadBotId }
  return { status: 200, body: { members: [...visibleUsers, ...participants.map(p => ({ ...p, memberType: p.memberType ?? 'agent', ...(p.id === leadOf[p.memberType ?? 'agent'] ? { lead: true } : {}) }))] } }
}

async function mutateGroupMember({ client, q, directory, req, userId, queueAgents }: GroupTx, group: GroupRow): Promise<GroupResponse> {
  if (req.method === 'POST' && group.role !== 'owner') return fail(403)
  const input = parse(member, req.body)
  if (req.method === 'POST') {
    if (group.creationPurpose === 'conversation' && input.memberType !== 'bot') return fail(422)
    if (!await directory(group.workspaceId, userId, [input])) return fail(404)
    await q(`INSERT INTO conversation_members ("conversationId","memberType","memberId",role) VALUES ($1,$2,$3,'member')
      ON CONFLICT ("conversationId","memberType","memberId") DO UPDATE SET "leftAt"=NULL,"joinedAt"=CASE WHEN conversation_members."leftAt" IS NULL THEN conversation_members."joinedAt" ELSE now() END`, [req.id, input.memberType, input.memberId])
  } else {
    const leavingSelf = input.memberType === 'user' && input.memberId === userId
    if (group.role !== 'owner' && !leavingSelf) return fail(403)
    // Owner transfer is not part of this API; never strand a group with no owner.
    const { rows } = await q('SELECT role FROM conversation_members WHERE "conversationId"=$1 AND "memberType"=$2 AND "memberId"=$3 AND "leftAt" IS NULL', [req.id, input.memberType, input.memberId])
    if (!rows.length) return fail(404)
    if (rows[0].role === 'owner') return fail(422)
    if (queueAgents && input.memberType === 'agent') await q('UPDATE conversations SET "leadAgentId"=NULL WHERE id=$1 AND "leadAgentId"=$2', [req.id, input.memberId])
    if (queueAgents && input.memberType === 'bot') await q('UPDATE conversations SET "leadBotId"=NULL WHERE id=$1 AND "leadBotId"=$2', [req.id, input.memberId])
    await q('UPDATE conversation_members SET "leftAt"=now() WHERE "conversationId"=$1 AND "memberType"=$2 AND "memberId"=$3', [req.id, input.memberType, input.memberId])
  }
  await groupListChanged(client, group.id, req.method === 'DELETE' && input.memberType === 'user' ? input.memberId : null)
  await groupChatChanged(client, group.id)
  return { status: 200, body: { ok: true } }
}

async function dispatchExistingGroup(tx: GroupTx): Promise<GroupResponse> {
  const { client, q, directory, req, userId, queueAgents } = tx
  // A link is a bounded view granted by its source group, never membership
  // in the private DM. Locate the group before taking the normal group lock.
  let groupId = req.id
  if (req.resource === 'links') {
    const { rows: [link] } = await q('SELECT "sourceConversationId" FROM conversation_links WHERE id=$1', [req.id])
    if (!link) return fail(404)
    groupId = link.sourceConversationId
  }
  // Writes serialize on the conversation row. A history read uses the committed
  // snapshot and does not take that lock, so an idle poll does not block a send.
  const { rows: groups } = await q<GroupRow>(`SELECT * FROM conversations WHERE id=$1 AND kind='group'${req.method === 'GET' ? '' : ' FOR UPDATE'}`, [groupId])
  const group = groups[0]
  const { rows: memberships } = await q(`SELECT role FROM conversation_members WHERE "conversationId"=$1 AND "memberType"='user' AND "memberId"=$2 AND "leftAt" IS NULL`, [groupId, userId])
  if (!group || !memberships.length || (group.creationPurpose === 'conversation' && group.createdBy !== userId) || !await directory(group.workspaceId, userId, [])) return fail(404)
  group.role = memberships[0].role
  if (req.resource === 'links' && req.method === 'GET') return getLinkedDmMessages(tx, group)
  if (req.resource === 'read' && ['GET', 'POST'].includes(req.method)) return handleGroupRead(tx, group)
  if (req.resource === 'conversations' && req.method === 'PATCH') return patchGroupLead(tx, group)
  if (req.resource === 'stop' && req.method === 'POST') {
    // 停止: any member may stop the reply the group is waiting on; what was already posted stays.
    if (!queueAgents) return fail(405)
    return { status: 200, body: { stopped: await stopGroupTurns(client, req.id!, userId) } }
  }
  if (req.resource === 'messages' && req.method === 'GET') return getGroupMessages(tx, group)
  if (req.resource === 'messages' && req.method === 'POST') return postGroupMessage(tx, group)
  if (req.resource === 'members' && req.method === 'GET') return listGroupMembers(tx, group)
  if (req.resource === 'members' && ['POST', 'DELETE'].includes(req.method)) return mutateGroupMember(tx, group)
  return fail(405)
}

/** Authenticate before checking existence. All history access is private and group-only.
 * Lock the conversation before membership changes and messages: removal cannot race a send.
 * bigint positions are JSON strings (never lossy JS numbers).
 */
export async function handleGroup(pool: Pool, directory: Directory, req: GroupRequest, queueAgents = false): Promise<GroupResponse> {
  let client: PoolClient | undefined
  try {
    const userId = req.userId
    if (!userId) return fail(401)
    if ((req.method !== 'GET' || req.resource === 'read' || req.resource === 'links') && req.origin) {
      let origin: URL
      try { origin = new URL(req.origin) } catch { return fail(403) }
      if (!['https:', 'http:'].includes(origin.protocol) || origin.host !== req.host) return fail(403)
    }
    if (req.id && !z.uuid().safeParse(req.id).success) return fail(404)
    client = await connectForCommitEffects(pool)
    await client.query('BEGIN')
    const tx: GroupTx = { client, q: client.query.bind(client), directory, req, userId, queueAgents }
    const response = req.resource === 'conversations' && req.method === 'POST'
      ? await createGroupConversation(tx)
      : req.resource === 'conversations' && req.method === 'GET'
        ? await listGroupConversations(tx)
        : await dispatchExistingGroup(tx)
    await client.query('COMMIT')
    return response
  } catch (error) {
    if (client) await client.query('ROLLBACK')
    if (error instanceof ChatFileError) return { status: error.code === 'notFound' ? 404 : 422, body: { error: error.code } }
    if (error instanceof Failure) return { status: error.status, body: { error: ({ 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 422: 'invalid_input', 405: 'method_not_allowed' } as Record<number, string>)[error.status] } }
    throw error
  } finally { client?.release() }
}
