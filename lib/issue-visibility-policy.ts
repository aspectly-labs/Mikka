import { and, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm'
import { issues } from './db/schema'
import { resourceAccessPredicate } from './resource-access/predicate'

export interface IssueVisibilityLinks { allowedIds: string[]; workspaceIds?: readonly string[] }

/** Numbering can leave both keys present. Restore rewrites the document with only the modern key. */
export function taskNotDeleted(content: SQLWrapper = issues.content) {
  return sql`coalesce(${content} #>> '{attrs,mikka,deletedAt}', ${content} #>> '{attrs,orvilo,deletedAt}') IS NULL`
}

/** Tenant authority is mandatory, including for the task's creator. Legacy
 * scope, team links and invitations are not alternate authorization sources. */
export function issueVisibilityPredicate(userId: string, links: IssueVisibilityLinks, includeDeleted = false) {
  return and(
    includeDeleted ? undefined : taskNotDeleted(),
    eq(issues.ownershipState, 'bound'),
    links.workspaceIds?.length ? inArray(issues.workspaceId, [...links.workspaceIds]) : sql`false`,
    resourceAccessPredicate(userId, issues.workspaceId, 'task', issues.id),
  )!
}
