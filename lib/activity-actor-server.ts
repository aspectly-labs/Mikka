import 'server-only'
import { and, eq, inArray } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import { db } from '@/lib/db'
import { users, agents, agentRuns } from '@/lib/db/schema'
import { activityActor } from './activity-actor'
import { activityActorView, type StoredActivityActor } from './activity-actor-view'
import { runAgentName } from './run-bot-name'

type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Record run provenance only while its immutable task, agent, and workspace binding is verified. */
export async function issueVersionActor(tx: Executor, userId: string, issueId: string, workspaceId: string | null) {
  const actor = activityActor(userId)
  if (!actor.sourceRunId) return actor
  if (actor.actorType !== 'agent' || !actor.actorId || !workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  const [source] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(and(
    eq(agentRuns.id, actor.sourceRunId), eq(agentRuns.userId, userId), eq(agentRuns.issueId, issueId),
    eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.agentId, actor.actorId),
  )).limit(1)
  if (!source) throw new ActionFailureError('workspaceAccessDenied')
  return actor
}

/** Only call after authorizing the issue/history. Actor ids cannot grant access. An agent actor is named by its Agent (Claude Code, Codex), never the Bot that dispatched it (R-78). */
export async function enrichActivityActors<T extends StoredActivityActor>(versions: T[], ownerId: string) {
  const userIds = [...new Set(versions.filter(row => row.actorType === 'user' && row.actorId).map(row => row.actorId!))]
  const agentIds = [...new Set(versions.filter(row => row.actorType === 'agent' && row.actorId).map(row => row.actorId!))]
  // OAuth client ids are not necessarily UUIDs and must not be queried as agents.id.
  const uuidAgents = agentIds.filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
  const [people, ownedAgents] = await Promise.all([
    userIds.length ? db.select({ id: users.id, name: users.name, avatarUrl: users.image }).from(users).where(inArray(users.id, userIds)) : [],
    uuidAgents.length ? db.select({ id: agents.id, name: runAgentName }).from(agents).where(and(eq(agents.userId, ownerId), inArray(agents.id, uuidAgents))) : [],
  ])
  return versions.map(row => ({ ...row, actor: activityActorView(row, people, ownedAgents.map(agent => ({ ...agent, avatarUrl: null }))) }))
}
