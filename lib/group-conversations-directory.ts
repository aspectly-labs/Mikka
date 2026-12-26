import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { Directory } from './group-conversations-store'
type Sources = {
  activeUsers(workspaceId: string, ids: string[]): Promise<string[]>
  ownedAgents(userId: string, ids: string[]): Promise<string[]>
  ownedBots?(workspaceId: string, userId: string, ids: string[]): Promise<string[]>
}
/** Explicit least privilege boundary: workspace membership never shares private agents. */
export function groupDirectory(sources: Sources): Directory {
  return async (workspaceId, userId, members) => {
    const users = [...new Set([userId, ...members.filter(m => m.memberType === 'user').map(m => m.memberId)])]
    const active = new Set(await sources.activeUsers(workspaceId, users))
    if (users.some(id => !active.has(id))) return false
    const ids = [...new Set(members.filter(m => m.memberType === 'agent').map(m => m.memberId))]
    if (ids.some(id => !z.uuid().safeParse(id).success)) return false
    if (ids.length) {
      const own = new Set(await sources.ownedAgents(userId, ids))
      if (ids.some(id => !own.has(id))) return false
    }
    const bots = [...new Set(members.filter(m => m.memberType === 'bot').map(m => m.memberId))]
    if (bots.some(id => !z.uuid().safeParse(id).success)) return false
    if (bots.length) {
      if (!sources.ownedBots) return false
      const own = new Set(await sources.ownedBots(workspaceId, userId, bots))
      if (bots.some(id => !own.has(id))) return false
    }
    return true
  }
}

export function groupOriginAllowed(req: { origin: string | null; host: string }) {
  if (!req.origin) return true
  const origin = URL.parse(req.origin)
  return origin?.host === req.host && ['http:', 'https:'].includes(origin.protocol)
}

/** Keep membership removal behind the conversation lock through the final response decision. */
export async function withGroupDecisionMember(pool: Pool, directory: Directory, conversationId: string, userId: string,
  work: (client: PoolClient, workspaceId: string) => Promise<{ status: number; body: unknown }>) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [group] } = await client.query<{ workspaceId: string }>(`SELECT c."workspaceId" FROM conversations c JOIN conversation_members m ON m."conversationId"=c.id
      WHERE c.id=$1 AND c.kind='group' AND m."memberType"='user' AND m."memberId"=$2 AND m."leftAt" IS NULL FOR SHARE OF c`, [conversationId, userId])
    const response = group && await directory(group.workspaceId, userId, [])
      ? await work(client, group.workspaceId)
      : { status: 404, body: { error: 'not_found' } }
    await client.query(response.status < 400 ? 'COMMIT' : 'ROLLBACK')
    return response
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}
