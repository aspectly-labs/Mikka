import 'server-only'
import { and, desc, eq, isNotNull, or } from 'drizzle-orm'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaceMembers, workspaces, workspaceSlugRedirects } from '@/lib/db/workspace-schema'
import { isValidWorkspaceSlug } from '@/lib/workspace-slug'

/** Resolve the current slug or a redirect and its active membership in one
 * snapshot. Switching workspaces still checks membership again on write. */
export async function readWorkspaceLink(userId: string, slug: string): Promise<{ workspaceId: string; slug: string } | null> {
  if (!isValidWorkspaceSlug(slug)) return null
  const redirect = workspaceDb.select({ id: workspaceSlugRedirects.workspaceId }).from(workspaceSlugRedirects)
    .where(eq(workspaceSlugRedirects.slug, slug))
  const direct = eq(workspaces.slug, slug)
  const [link] = await workspaceDb.select({ workspaceId: workspaces.id, slug: workspaces.slug }).from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'),
      isNotNull(workspaces.slug), or(direct, eq(workspaces.id, redirect))))
    .orderBy(desc(direct)).limit(1)
  return link?.slug && isValidWorkspaceSlug(link.slug) ? { workspaceId: link.workspaceId, slug: link.slug } : null
}
