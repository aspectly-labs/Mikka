import type { PoolClient } from 'pg'
import { publishLiveTargets } from './publish'
import type { LiveInvalidation } from '@mikka/protocol/live'
import type { LiveScope } from './scope'

type Database = Pick<PoolClient, 'query'>
type Target = { scope: LiveScope; events: LiveInvalidation[] }

// Only the list may include a former member, to clear its already-known list key.
export async function groupParticipants(database: Database, conversationId: string, removedUserId: string | null = null) {
  const { rows: [group] } = await database.query<{ workspaceId: string; members: string[] }>(
    `SELECT c."workspaceId",array_agg(m."memberId") AS members
     FROM conversations c JOIN conversation_members m ON m."conversationId"=c.id
     WHERE c.id=$1 AND c.kind='group' AND m."memberType"='user' AND (m."leftAt" IS NULL OR m."memberId"=$2)
     GROUP BY c."workspaceId"`, [conversationId, removedUserId])
  return group
}

/** The group chats a Bot is an active member of: its look is part of each group's avatar in the chat list (R-36). */
export async function botGroups(database: Database, botId: string) {
  const { rows } = await database.query<{ conversationId: string }>(
    `SELECT DISTINCT "conversationId" FROM conversation_members WHERE "memberType"='bot' AND "memberId"=$1 AND "leftAt" IS NULL`, [botId])
  return rows.map(row => row.conversationId)
}

/**
 * One group chat's page (its messages, who is answering, its members and the
 * reactions on its messages) changed. Its key carries the group's id, which only
 * its current human members receive, each on their channel for the group's
 * workspace (the same channel their group_list arrives on). A member who left
 * gets nothing: their page reads 404 at its next read. No message crosses.
 */
export async function groupChatTargets(database: Database, workspaceDatabase: Database, conversationId: string): Promise<Target[]> {
  const group = await groupParticipants(database, conversationId)
  if (!group) return []
  const { rows } = await workspaceDatabase.query<LiveScope>(
    `SELECT m."userId" AS "ownerId",w.id AS "workspaceId" FROM mikka_workspaces w
      JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
      WHERE w.id=$1 AND m."userId"=ANY($2::text[])`, [group.workspaceId, group.members])
  return rows.map(scope => ({ scope, events: [{ kind: 'group_chat', id: conversationId }] }))
}

/** A Bot's name or look changed: each group chat it is in re-reads its members, for its current human members only. */
export async function botGroupChatTargets(database: Database, workspaceDatabase: Database, botId: string): Promise<Target[]> {
  const groups = await botGroups(database, botId)
  return (await Promise.all(groups.map(id => groupChatTargets(database, workspaceDatabase, id)))).flat()
}

/** The group chats that hold these messages (a reaction names a message only). */
async function messageGroups(database: Database, messageIds: readonly string[]) {
  const { rows } = await database.query<{ conversationId: string }>(
    `SELECT DISTINCT "conversationId" FROM conversation_messages WHERE id=ANY($1::uuid[])`, [messageIds])
  return rows.map(row => row.conversationId)
}

/**
 * Register at the real writer: nothing is sent before its COMMIT, a rollback
 * sends nothing, and an autocommitted write sends after it. Sent on its own,
 * never batched with group_list: a gateway that does not know this kind yet
 * refuses only this request (the app keeps its minute fallback for it).
 */
export const groupChatChanged = (executor: object, conversationId: string, readerId?: string) =>
  publishLiveTargets(executor, readerId ? `group-chat:${conversationId}:reader:${readerId}` : `group-chat:${conversationId}`, async (database, workspace) => {
    const targets = await groupChatTargets(database, workspace, conversationId)
    return readerId ? targets.filter(target => target.scope.ownerId === readerId) : targets
  })

export const botGroupChatsChanged = (executor: object, botId: string) => publishLiveTargets(executor, `group-chat:bot:${botId}`, (database, workspace) => botGroupChatTargets(database, workspace, botId))

/** A reaction was set or cleared: the group chats holding these messages re-read (a bot chat's are its owner's own). */
export const groupMessagesChanged = (executor: object, messageIds: readonly string[]) =>
  publishLiveTargets(executor, `group-chat:messages:${[...messageIds].sort().join(',')}`, async (database, workspace) =>
    (await Promise.all((await messageGroups(database, messageIds)).map(id => groupChatTargets(database, workspace, id)))).flat())
