import { hostedBillingScope } from '@/lib/abuse/context'
import { groupDirectory } from '@/lib/group-conversations-directory'
import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { groupsWithPendingTurns, processGroupTurn } from '@/lib/coordinator/group-turns'
import { groupRuntime } from '@/lib/coordinator/group-runtime'
import { and, eq, inArray } from 'drizzle-orm'
import { auth, apiWorkspaceAllowed } from '@/lib/api-auth'
import { db, pool } from '@/lib/db'
import { agents, bots } from '@/lib/db/schema'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { handleGroup, type GroupRequest } from '@/lib/group-conversations-store'
import { groupsWithPendingTaskReports, reconcileGroupTaskReports } from '@/lib/coordinator/group-factory'
import { handleGroupDecisionQuality } from '@/lib/coordinator/group-decision-feedback'
import { handleGroupDecisionReplay } from '@/lib/coordinator/group-decision-replay-api'

/** Workspace membership grants user-directory access, NOT another user's private agents.
 * Until agents have an explicit workspace sharing model, only caller-owned agents qualify.
 * This adapter never returns agent configuration, credentials, runs or private history.
 */
const directory = groupDirectory({
  async activeUsers(workspaceId, ids) {
    const rows = await workspaceDb.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(
      eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.status, 'active'), inArray(workspaceMembers.userId, ids),
    ))
    return rows.map(row => row.id)
  },
  async ownedAgents(userId, ids) {
    const rows = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.userId, userId), inArray(agents.id, ids)))
    return rows.map(row => row.id)
  },
  async ownedBots(workspaceId, userId, ids) {
    const rows = await db.select({ id: bots.id }).from(bots).where(and(eq(bots.ownerId, userId), eq(bots.workspaceId, workspaceId), inArray(bots.id, ids)))
    return rows.map(row => row.id)
  },
})
export async function respondGroupDecisionQuality(request: Request, conversationId: string) {
  const session = await auth.api.getSession({ headers: request.headers })
  const url = new URL(request.url)
  const scoped: typeof directory = async (workspaceId, userId, members) => Boolean(session && apiWorkspaceAllowed(session, workspaceId)) && directory(workspaceId, userId, members)
  const result = await handleGroupDecisionQuality(pool, scoped, { userId: session?.user?.id ?? null, conversationId,
    method: request.method, origin: request.headers.get('origin'), host: request.headers.get('host') ?? url.host,
    body: request.method === 'POST' ? await request.text().catch(() => '') : undefined, limit: url.searchParams.get('limit') })
  return RouteResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'private, no-store' } })
}
export async function respondGroupDecisionReplay(request:Request,conversationId:string) {
  const session=await auth.api.getSession({headers:request.headers})
  const url=new URL(request.url)
  const scoped:typeof directory=async(workspaceId,userId,members)=>Boolean(session && apiWorkspaceAllowed(session,workspaceId)) && directory(workspaceId,userId,members)
  const {invokeDecision}=await import('@/lib/coordinator/decide')
  const result=await handleGroupDecisionReplay(pool,scoped,{userId:session?.user?.id ?? null,conversationId,method:request.method,
    origin:request.headers.get('origin'),host:request.headers.get('host') ?? url.host,body:await request.text().catch(()=>''),signal:request.signal},invokeDecision)
  return RouteResponse.json(result.body,{status:result.status,headers:{'Cache-Control':'private, no-store'}})
}
export async function respondGroup(request: Request, resource: GroupRequest['resource'], id?: string, idempotencyKey?: string) {
  const session = await auth.api.getSession({ headers: request.headers })
  const url = new URL(request.url)
  const scopedDirectory: typeof directory = async (workspaceId, userId, members) => (!session || apiWorkspaceAllowed(session, workspaceId)) && directory(workspaceId, userId, members)
  const result = await handleGroup(pool, scopedDirectory, {
    userId: session?.user?.id ?? null, method: request.method as GroupRequest['method'], resource, id,
    origin: request.headers.get('origin'),
    // Do not trust client-controlled x-forwarded-host to satisfy the Origin check.
    host: request.headers.get('host') ?? url.host,
    body: request.method !== 'GET' ? await request.text().catch(() => '') : undefined,
    idempotencyKey,
    before: url.searchParams.get('before'), after: url.searchParams.get('after'), limit: url.searchParams.get('limit'), workspaceId: url.searchParams.get('workspaceId') ?? session?.tokenWorkspaceId,
  }, true)
  if (resource === 'messages' && id && request.method === 'POST' && result.status < 300) {
    // Only a committed send starts a request-bound worker (#2820: reads never do;
    // the minute cron's resumePendingGroupTurns recovers turns and task reports that outlive a request).
    afterJob('after:group-turn', () => drainGroupTurns(id, Date.now() + 220000))
  }
  return RouteResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'private, no-store' } })
}

/** Runs a group's pending turns one after another until none is left or the deadline nears. */
export async function drainGroupTurns(conversationId: string, deadline: number) {
  try {
    let workspaceId: string | undefined
    while (Date.now() < deadline - 20000) {
      // Each claimed message binds its own payer. The group stays in the same workspace.
      workspaceId ??= (await pool.query('SELECT "workspaceId" FROM conversations WHERE id=$1', [conversationId])).rows[0]?.workspaceId
      if (!workspaceId || !await hostedBillingScope.run({ workspaceId }, () => processGroupTurn(pool, conversationId, groupRuntime, deadline))) break
    }
    await reconcileGroupTaskReports(conversationId)
  } catch { console.error('Group turn failed; retained in group_turns without automatic replay') }
}

/**
 * The minute cron's sweep: a turn whose request ended before it ran (a send whose worker
 * was cut off, a group nobody is looking at) still runs. One group at a time; a group a
 * request is already working on keeps its lock and is skipped.
 */
export async function resumePendingGroupTurns(deadline: number) {
  let groups = 0
  for (const conversationId of new Set([...await groupsWithPendingTurns(pool),...await groupsWithPendingTaskReports(pool)])) {
    if (Date.now() >= deadline - 20000) break
    await drainGroupTurns(conversationId, deadline)
    groups++
  }
  return { groups }
}
