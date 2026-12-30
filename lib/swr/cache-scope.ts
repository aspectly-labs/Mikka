import 'server-only'
import { cookies } from '@/lib/server-runtime/headers'
import { and, asc, desc, eq, or, sql } from 'drizzle-orm'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaceMembers, workspaces } from '@/lib/db/workspace-schema'
import { organizationWorkspaces } from '@/lib/db/governance-schema'
import { currentRequestScope } from '@/apps/api/src/context'
import { JSONB_UUID_PATTERN } from '@/lib/primitives/jsonb-predicates'
import { workspaceSelection } from '@/lib/workspace-selection'
import { filterEnterpriseWorkspaceLinks } from '@/lib/enterprise/access'
import type { enterprisePrincipal, EnterprisePrincipal, EnterpriseReader } from '@/lib/enterprise/principal'

const canonicalWorkspaceId = new RegExp(JSONB_UUID_PATTERN)

/** Keep the selected cache gate and owner Live route on one fresh membership
 * read. The Live ticket endpoint independently authorizes the hinted scope. */
export async function authorizedBootstrapScopes(reader: EnterpriseReader & { [enterprisePrincipal]: EnterprisePrincipal }, requestedId?: string) {
  const unavailable = { cacheWorkspace: null, liveHomeWorkspaceId: null }
  const userId = reader.id
  const selection = workspaceSelection(currentRequestScope()?.headers)
  if (selection.present && !selection.workspaceId) return unavailable
  // A cache namespace must match the selected remote data requests. An
  // explicit business target can be read separately, but cannot relabel them.
  if (selection.present && requestedId && requestedId !== selection.workspaceId) return unavailable
  const selected = requestedId ?? selection.workspaceId ?? (await cookies()).get('mikka-workspace')?.value
  // Preserve exact string matching before PostgreSQL can normalize or reject a cookie.
  const preferred = selected && canonicalWorkspaceId.test(selected) ? [desc(eq(workspaces.id, selected))] : []
  const [workspace] = await workspaceDb.select({
    id: workspaces.id, role: workspaceMembers.role,
    factorAt: workspaces.twoFactorRequiredAt, organizationId: organizationWorkspaces.organizationId,
    // The personal-owner unique index allows at most one eligible home before LIMIT.
    liveHomeWorkspaceId: sql<string | null>`max(${workspaces.id}::text) filter (where ${workspaces.kind} = 'personal') over ()`,
  }).from(workspaces).innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .leftJoin(organizationWorkspaces, eq(organizationWorkspaces.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'),
      or(eq(workspaces.kind, 'team'), eq(workspaces.userId, userId))))
    .orderBy(...preferred, asc(workspaces.createdAt)).limit(1)
  if (!workspace || ((requestedId || selection.present) && workspace.id !== selected)) return unavailable
  if (!(await filterEnterpriseWorkspaceLinks(reader, [workspace])).length) return unavailable
  return {
    cacheWorkspace: { workspaceId: workspace.id, role: workspace.role },
    liveHomeWorkspaceId: workspace.liveHomeWorkspaceId,
  }
}
