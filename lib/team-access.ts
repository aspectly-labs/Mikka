import { getTranslations } from '@/lib/intl/i18n-server'
import 'server-only'
import { and, count, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { alias, type PgSelect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaces, workspaceMembers } from '@/lib/db/workspace-schema'
import { teams, teamMembers } from '@/lib/db/team-schema'
import { WorkspaceError, type WorkspaceTransaction } from '@/lib/workspace-access'

export type TeamScope = { id: string; workspaceId: string }

/** Permission identity for reads that do not display team settings. */
export async function accessibleTeamScopes(userId: string, workspaceId?: string): Promise<TeamScope[]> {
  return workspaceDb.select({ id: teams.id, workspaceId: teams.workspaceId }).from(teams)
    .innerJoin(workspaceMembers, and(
      eq(workspaceMembers.workspaceId, teams.workspaceId),
      eq(workspaceMembers.userId, userId),
      eq(workspaceMembers.status, 'active'),
    ))
    .where(workspaceId ? eq(teams.workspaceId, workspaceId) : undefined)
    .orderBy(teams.createdAt)
}

const teamFields = {
  id: teams.id, workspaceId: teams.workspaceId, name: teams.name, identifier: teams.identifier,
  description: teams.description, archivedAt: teams.archivedAt, workspaceRole: workspaceMembers.role, role: teamMembers.role,
}

function teamRows<T extends PgSelect>(query: T, userId: string, workspaceId: string, filter?: SQL) {
  return query
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, teams.workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active')))
    .innerJoin(workspaces, and(eq(workspaces.id, teams.workspaceId), eq(workspaces.kind, 'team')))
    .leftJoin(teamMembers, and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, userId)))
    .where(and(eq(teams.workspaceId, workspaceId), filter)).orderBy(teams.createdAt)
}

export async function accessibleTeams(userId: string, workspaceId: string) {
  const query = workspaceDb.select(teamFields).from(teams).$dynamic()
  return teamRows(query, userId, workspaceId, isNull(teams.archivedAt))
}

export async function teamDirectory(userId: string, workspaceId: string) {
  const roster = alias(teamMembers, 'roster')
  const active = alias(workspaceMembers, 'active')
  const query = workspaceDb.select({ ...teamFields, memberCount: count(active.userId) }).from(teams).$dynamic()
  return teamRows(query, userId, workspaceId)
    .leftJoin(roster, eq(roster.teamId, teams.id))
    .leftJoin(active, and(eq(active.workspaceId, teams.workspaceId), eq(active.userId, roster.userId), eq(active.status, 'active')))
    .groupBy(teams.id, workspaceMembers.role, teamMembers.role)
}

export async function requireTeam(tx: WorkspaceTransaction, id: string, userId: string, manage = false, expectedWorkspaceId?: string) {
  const i18nText = await getTranslations();
  z.uuid().parse(id)
  const [scope] = await tx.select({ workspaceId: teams.workspaceId }).from(teams).where(eq(teams.id, id)).limit(1)
  if (!scope) throw new WorkspaceError(i18nText("FeatureCopy.c_f061da49"))
  // A caller already holding tenant/relation locks must never enter another
  // tenant's lock order, even to reject that destination afterwards.
  if (expectedWorkspaceId && scope.workspaceId !== expectedWorkspaceId) throw new WorkspaceError('workspaceAccessDenied')
  // Tenant/member SHARE matches withTaskWorkspace. Upgrading those locks after
  // taking the relation lock deadlocks two concurrent relation mutations.
  const [workspace] = await tx.select({ kind: workspaces.kind, userId: workspaces.userId }).from(workspaces)
    .where(eq(workspaces.id, scope.workspaceId)).for('share').limit(1)
  if (!workspace || (workspace.kind === 'personal' && workspace.userId !== userId)) throw new WorkspaceError('workspaceAccessDenied')
  const [actor] = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, scope.workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'))).for('share').limit(1)
  if (!actor) throw new WorkspaceError('workspaceAccessDenied')
  await lockTeamRelations(tx)
  const [team] = await tx.select({ id: teams.id, workspaceId: teams.workspaceId, name: teams.name, identifier: teams.identifier, archivedAt: teams.archivedAt }).from(teams)
    .where(and(eq(teams.id, id), eq(teams.workspaceId, scope.workspaceId))).for('update').limit(1)
  if (!team) throw new WorkspaceError(i18nText("FeatureCopy.c_f061da49"))
  const [membership] = await tx.select({ role: teamMembers.role }).from(teamMembers).where(and(eq(teamMembers.teamId, id), eq(teamMembers.userId, userId))).limit(1)
  if (manage && actor.role !== 'admin' && membership?.role !== 'owner') throw new WorkspaceError(i18nText("FeatureCopy.c_3a2b2e58"))
  return { ...team, admin: actor.role, workspaceKind: workspace.kind, role: membership?.role ?? null }
}

/** Archive preserves read access, but cannot receive new work or members. */
export async function requireActiveTeam(tx: WorkspaceTransaction, id: string, userId: string, manage = false, expectedWorkspaceId?: string) {
  const team = await requireTeam(tx, id, userId, manage, expectedWorkspaceId)
  if (team.workspaceKind === 'personal') throw new WorkspaceError('teamPersonalWorkspace')
  if (team.archivedAt) throw new WorkspaceError('teamArchived')
  return team
}
export async function lockTeamRelations(tx: WorkspaceTransaction) {
  // Tasks and projects share a relation lock because their records live in separate databases.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('mikka-team-relations', 0))`)
}
