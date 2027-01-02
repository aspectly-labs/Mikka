import 'server-only'
import { projectOwnerBotRow } from '@/lib/bot-projection'

/** Resolve the current Bot only where work enters. Historical rows keep their original scope. */
export interface CoordinatorBot { botId: string; workspaceId: string }

/** The person's personal workspace, created when they have none yet (as the app does on their first page). */
async function activePersonalWorkspaceId(ownerId: string): Promise<string | undefined> {
  const { workspacePool } = await import('@/lib/workspace-db')
  return (await workspacePool.query<{ id: string }>(`SELECT w.id FROM mikka_workspaces w
      JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=$1 AND m.status='active'
    WHERE w."userId"=$1 AND w.kind='personal' LIMIT 1`, [ownerId])).rows[0]?.id
}

async function createPersonalWorkspace(ownerId: string): Promise<string> {
  const { pool } = await import('@/lib/db')
  const [person] = (await pool.query<{ id: string; email: string; name: string }>('SELECT id,email,name FROM "user" WHERE id=$1', [ownerId])).rows
  if (!person) throw Object.assign(new Error('workspaceAccessDenied'), { code: 'workspaceAccessDenied' })
  return (await import('@/lib/personal-workspace')).ensurePersonalWorkspace(person, 'zh-CN')
}

export async function personalWorkspaceId(ownerId: string): Promise<string> {
  return await activePersonalWorkspaceId(ownerId) ?? await createPersonalWorkspace(ownerId)
}

/** Resolve the requested workspace or use the personal one for new unscoped work. */
export async function coordinatorBot(ownerId: string, requestedWorkspaceId: string | null): Promise<CoordinatorBot> {
  const workspaceId = requestedWorkspaceId ?? await personalWorkspaceId(ownerId)
  const [{ pool }, { workspacePool }, { ensureCoordinatorBot }] = await Promise.all([
    import('@/lib/db'), import('@/lib/workspace-db'), import('@/lib/computer/auto-runtime'),
  ])
  // Only a workspace the person is an active member of gets their Coordinator.
  const member = await workspacePool.query('SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status=\'active\'', [workspaceId, ownerId])
  if (!member.rowCount) throw Object.assign(new Error('workspaceAccessDenied'), { code: 'workspaceAccessDenied' })
  return { botId: await ensureCoordinatorBot(pool, { userId: ownerId, workspaceId }), workspaceId }
}

/** The chat a bot id names: the bot's own, or the person's Coordinator in `workspaceId` when the work has no bot of its own. */
export async function chatBotId(ownerId: string, botId: string | null | undefined, workspaceId: string | null): Promise<string> {
  return botId ?? (await coordinatorBot(ownerId, workspaceId)).botId
}

/**
 * The chat a signed-in request names: its bot, or the Coordinator of the workspace the request has open
 * (a token's own workspace, else the person's active one). For web and mobile entry points.
 */
export async function openChatBotId(user: { id: string; email: string; name: string; image?: string | null }, botId: string | null | undefined): Promise<string> {
  if (botId) return botId
  const { loadWorkspaceContext } = await import('@/lib/workspace-access')
  return chatBotId(user.id, null, (await loadWorkspaceContext(undefined, user)).workspace.id)
}

/**
 * The bot list (web left column, mobile home): the person's bots in this
 * workspace. The route default is metadata, not a pin, privilege or special role.
 */
export async function listOwnerBots(ownerId: string, workspaceId: string) {
  const [{ db }, { bots }, { and, asc, eq, isNull, sql }] = await Promise.all([import('@/lib/db'), import('@/lib/db/schema'), import('drizzle-orm')])
  const { ActionFailureError } = await import('@/lib/action-error')
  const selected = await coordinatorBot(ownerId, workspaceId).catch(error => {
    if (error instanceof ActionFailureError && error.code === 'botNotFound') return null
    throw error
  })
  if (!selected) return []
  const { botId } = selected
  const isCoordinator = sql<boolean>`${bots.id} = ${botId}`
  // Show each Bot’s real resource policy and Environment.
  const visibility = sql<'shared' | 'private'>`coalesce((select p.visibility from resource_access_policies p where p.kind='bot' and p.id=${bots}."id"),'private')`
  const rows = await db.select({ id: bots.id, name: bots.name, factoryName: bots.factoryName, color: bots.color, shape: bots.shape, coordinator: isCoordinator, environmentId: bots.environmentId, visibility }).from(bots)
    // An archived bot leaves the person's lists (lib/bot-lifecycle.ts); its chat stays reachable by address.
    .where(and(eq(bots.ownerId, ownerId), eq(bots.workspaceId, workspaceId), isNull(bots.archivedAt)))
    .orderBy(asc(bots.createdAt), asc(bots.id))
  return rows.map(projectOwnerBotRow)
}
