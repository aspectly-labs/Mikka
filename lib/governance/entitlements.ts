import 'server-only'
import { and, count, countDistinct, eq, inArray, sql } from 'drizzle-orm'
import { organizations, organizationEntitlements, organizationMembers, organizationWorkspaces } from '@/lib/db/governance-schema'
import { workspaceEntitlements } from '@/lib/db/team-entitlements-schema'
import { workspaceMembers, workspaces } from '@/lib/db/workspace-schema'
import type { WorkspaceTransaction } from '@/lib/workspace-access'
import { getRuntimeConfig } from '@/lib/runtime-config'
import { deploymentMode } from './edition'
import { GovernanceError } from './errors'
import { resolveEntitlements, seatAdmissionAllowed, type DeploymentMode } from './policy'

/** Lock order for every admission/link/plan write is workspace -> organization. */
export async function lockWorkspaceEntitlements(tx: WorkspaceTransaction, workspaceId: string, mode: DeploymentMode = deploymentMode()) {
  const [workspace] = await tx.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update').limit(1)
  if (!workspace) throw new GovernanceError('not_found')
  const [link] = await tx.select({ organizationId: organizationWorkspaces.organizationId }).from(organizationWorkspaces).where(eq(organizationWorkspaces.workspaceId, workspaceId)).limit(1)
  const organizationId = link?.organizationId ?? null
  if (organizationId) {
    const [organization] = await tx.select({ archivedAt: organizations.archivedAt }).from(organizations).where(eq(organizations.id, organizationId)).for('update')
    if (!organization || organization.archivedAt) throw new GovernanceError('access_denied')
  }
  const [grants] = await tx.select({ local: workspaceEntitlements, organization: organizationEntitlements }).from(workspaces)
    .leftJoin(workspaceEntitlements, eq(workspaceEntitlements.workspaceId, workspaces.id))
    .leftJoin(organizationEntitlements, organizationId ? eq(organizationEntitlements.organizationId, organizationId) : sql`false`)
    .where(eq(workspaces.id, workspaceId)).limit(1)
  const entitlements = resolveEntitlements({
    mode,
    kind: workspace.kind,
    grants: [grants?.local, grants?.organization],
    capabilityOverrides: getRuntimeConfig('planEntitlementOverrides'),
  })
  return { organizationId, entitlements }
}

/** Only human identities occupy workspaceMembers; machines/Bots/invitations use other tables. */
export async function activeHumanSeats(tx: WorkspaceTransaction, workspaceId: string | null, organizationId: string | null, userId: string | null = null) {
  const { workspaceId: space, userId: human, status } = workspaceMembers
  const local = sql`${space} = ${workspaceId}`
  const scope = organizationId ? inArray(space, tx.select({ id: organizationWorkspaces.workspaceId })
    .from(organizationWorkspaces).where(eq(organizationWorkspaces.organizationId, organizationId))) : local
  const [seats] = await tx.select({
    current: organizationId ? countDistinct(human) : count(),
    workspaceActiveHumans: organizationId ? sql<number>`count(*) filter (where ${local})::int` : count(),
    alreadyActive: sql<boolean>`count(*) filter (where ${human} = ${userId}) > 0`,
  }).from(workspaceMembers).where(and(scope, eq(status, 'active')))
  return seats
}

/** Caller must hold this transaction until its insert/reactivation commits. */
export async function assertActiveHumanAdmission(tx: WorkspaceTransaction, workspaceId: string, userId: string, mode?: DeploymentMode) {
  const scope = await lockWorkspaceEntitlements(tx, workspaceId, mode)
  if (scope.organizationId) {
    const [member] = await tx.select({ status: organizationMembers.status }).from(organizationMembers)
      .where(and(eq(organizationMembers.organizationId, scope.organizationId), eq(organizationMembers.userId, userId))).limit(1)
    if (member?.status === 'suspended') throw new GovernanceError('access_denied')
  }
  const limit = scope.entitlements.activeHumanLimit
  if (limit !== null && !seatAdmissionAllowed({ limit, ...await activeHumanSeats(tx, workspaceId, scope.organizationId, userId) })) throw new GovernanceError('seat_limit')
  return scope
}

export async function workspaceGovernanceSummary(tx: WorkspaceTransaction, workspaceId: string) {
  const { organizationId, entitlements } = await lockWorkspaceEntitlements(tx, workspaceId)
  const { current: activeHumans, workspaceActiveHumans } = await activeHumanSeats(tx, workspaceId, organizationId)
  return { organizationId, ...entitlements, activeHumans, workspaceActiveHumans,
    overLimit: entitlements.activeHumanLimit !== null && activeHumans > entitlements.activeHumanLimit }
}
