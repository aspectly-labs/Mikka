import { and, eq, inArray, sql } from 'drizzle-orm'
import { issues } from './db/schema'
import { resourceAccessPredicate } from './resource-access/predicate'
import { taskDeletedAt } from './task-deletion'

/** Tenant authority is mandatory, including for the task's creator. Legacy
 * scope, team links and invitations are not alternate authorization sources. */
export function issueVisibilityPredicate(userId: string, workspaceIds: readonly string[], includeDeleted = false) {
  return and(
    includeDeleted ? undefined : sql`${taskDeletedAt(issues.content)} IS NULL`,
    eq(issues.ownershipState, 'bound'),
    workspaceIds.length ? inArray(issues.workspaceId, [...workspaceIds]) : sql`false`,
    resourceAccessPredicate(userId, issues.workspaceId, 'task', issues.id),
  )!
}
