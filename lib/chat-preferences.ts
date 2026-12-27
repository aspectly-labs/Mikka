import 'server-only'
import { pool } from '@/lib/db'
import { groupChatChanged } from '@/lib/live/groups'
import { groupListReadChanged } from '@/lib/live/lists'

/** Whether the person turned 通知 off for this chat. */
export async function chatMuted(userId: string, botId: string): Promise<boolean> {
  const { rows } = await pool.query<{ muted: boolean }>('SELECT muted FROM chat_preferences WHERE "userId"=$1 AND "chatKey"=$2', [userId, botId])
  return rows[0]?.muted ?? false
}

const inGroup = async (userId: string, conversationId: string) =>
  Boolean((await pool.query(`SELECT 1 FROM conversation_members WHERE "conversationId"=$1::uuid AND "memberType"='user' AND "memberId"=$2 AND "leftAt" IS NULL`, [conversationId, userId])).rowCount)

/** Only the reader’s active membership may advance the manual unread revision. */
export async function markGroupUnread(userId: string, conversationId: string): Promise<'ok' | 'notFound'> {
  if (!await inGroup(userId, conversationId)) return 'notFound'
  await pool.query(`WITH manual_revision AS (
    INSERT INTO conversation_reads AS r ("userId","conversationId","unreadRevision")
    VALUES ($1,$2,1)
    ON CONFLICT ("userId","conversationId") DO UPDATE SET "unreadRevision"=r."unreadRevision"+1
  ) INSERT INTO chat_preferences ("userId","chatKey","markedUnread")
    VALUES ($1,$2,true)
    ON CONFLICT ("userId","chatKey") DO UPDATE SET "markedUnread"=true, "updatedAt"=now()`, [userId, conversationId])
  await groupListReadChanged(pool, conversationId, userId)
  // An open transcript must read the new personal revision before acknowledging its end.
  await groupChatChanged(pool, conversationId, userId)
  return 'ok'
}
