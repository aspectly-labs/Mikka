import 'server-only'
import { and, eq, inArray } from 'drizzle-orm'
import type { db } from '@/lib/db'
import { issues, users } from '@/lib/db/schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { requireIssueAccessWithoutBody } from '@/lib/issue-access'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction } from '@/lib/issue-scope-authorization'
import { workspaceDb } from '@/lib/workspace-db'

/** The workspace DB owns membership; the APP DB owns public assignee details. */
export async function workspaceAssigneeChoices(workspaceId: string, app: Pick<typeof db, 'select'>, membership: Pick<typeof workspaceDb, 'select'>) {
  const active = await membership.select({ id: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.status, 'active')))
  return active.length ? app.select({ id: users.id, name: users.name, image: users.image }).from(users)
    .where(inArray(users.id, active.map(member => member.id))) : []
}

type Context = {
  tx: Pick<typeof db, 'select'>
  user: Awaited<ReturnType<typeof requireIssueAccessWithoutBody>>['user']
  workspaceId: string
  members: Awaited<ReturnType<typeof workspaceAssigneeChoices>>
  isOwner: boolean
}

/** Read the selected projection while the same admitted Task is still locked. */
export async function withTaskAssigneeChoices<T>(id: string, select: (context: Context) => T | Promise<T>) {
  const { issue, user } = await requireIssueAccessWithoutBody(id, { projection: 'lock' })
  return withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion })
      .from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    const workspaceId = locked.workspaceId!
    const members = await workspaceAssigneeChoices(workspaceId, tx, workspaceDb)
    return select({ tx, user, workspaceId, members, isOwner: user.id === issue.userId })
  })
}
