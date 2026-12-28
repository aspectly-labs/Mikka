'use server'

import { and, eq } from 'drizzle-orm'
import { runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { db, pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { documentLiveWorkspace } from '@/lib/live/panels'
import { issues, issueMembers, issueVersions, users } from '@/lib/db/schema'
import { requireIssueAccess } from '@/lib/issue-access'
import { readIssueMetadata, withIssueMetadata } from '@/lib/issue-metadata'
import { activityActor } from '@/lib/activity-actor'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction, withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { issueListChanged } from '@/lib/live/lists'
import { issueMembersChanged } from '@/lib/live/issue-detail'
import { mayGrantOwnerRole, mayManageMembers, mayMuteMember, maySetSubscription, type MembershipCaller } from '@/lib/issue-member-role'

export async function listMembers(id: string) {
  const { issue, user } = await requireIssueAccess(id)
  const result = await withIssueReadTransaction(async tx => {
  const [locked] = await tx.select({ userId: issues.userId, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(eq(issues.id, id)).for('share')
  requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
  await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
  const members = await tx.select({ id: users.id, name: users.name, email: users.email, image: users.image, role: issueMembers.role, subscribed: issueMembers.subscribed, invitedBy: issueMembers.invitedBy, createdAt: issueMembers.createdAt }).from(issueMembers)
    .innerJoin(users, eq(users.id, issueMembers.memberId)).where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, issue.userId))).orderBy(issueMembers.createdAt, users.id)
  const [owner] = await tx.select({ id: users.id, name: users.name, email: users.email, image: users.image }).from(issues)
    .innerJoin(users, eq(users.id, issues.userId)).where(and(eq(issues.id, id), eq(issues.userId, issue.userId))).limit(1)
  if (!owner) throw new Error('issue owner not found')
  return { members, owner, currentUserId: user.id, isOwner: issue.userId === user.id }
  })
  // The channel its `issue_members` key arrives on; null reads once a minute.
  return { ...result, live: { workspaceId: await documentLiveWorkspace(pool, workspacePool, issue.id, user.id) } }
}
export async function inviteMember(id: string, email: string): Promise<ActionResult<{ success: true; member: { id: string; name: string; email: string; image: string | null; role: 'owner' | 'member'; subscribed: boolean; invitedBy: string | null; createdAt: Date } }>> {
  return runAction(async () => {
    const { issue, user } = await requireIssueAccess(id)
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      // The task's owner always may invite; a member with the owner role may too (ALE-29).
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      if (!mayManageMembers(await callerFor(tx, id, user.id, issue.userId))) return { error: 'memberOwnerOnly' }
      const [member] = await tx.select({ id: users.id, name: users.name, email: users.email, image: users.image }).from(users).where(eq(users.email, email)).limit(1)
      if (!member || member.id === user.id) return { error: 'memberNotRegistered' }
      const [added] = await tx.insert(issueMembers).values({ issueId: id, userId: user.id, memberId: member.id, invitedBy: user.id }).onConflictDoNothing()
        .returning({ createdAt: issueMembers.createdAt, role: issueMembers.role, subscribed: issueMembers.subscribed, invitedBy: issueMembers.invitedBy })
      if (!added) return { error: 'memberAlreadyAdded' }
      await issueMembersChanged(tx, id)
      return { success: true, member: { ...member, ...added } }
    }))
  })
}
/** The rules in lib/issue-member-role.ts, given the caller's row for this task. */
async function callerFor(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], issueId: string, accountId: string, ownerId: string): Promise<MembershipCaller> {
  if (accountId === ownerId) return { accountId, ownerId, role: null }
  const [member] = await tx.select({ role: issueMembers.role }).from(issueMembers)
    .where(and(eq(issueMembers.issueId, issueId), eq(issueMembers.memberId, accountId))).limit(1)
  return { accountId, ownerId, role: member?.role ?? null }
}

/** Grants or revokes a member's owner role, so they can invite in their turn. */
export async function setMemberRole(id: string, memberId: string, role: 'owner' | 'member'): Promise<ActionResult<{ success: true }>> {
  return runAction(async () => {
    const { issue, user } = await requireIssueAccess(id)
    // Only the task's own owner hands out the role that can invite; a delegated
    // owner cannot create more owners.
    if (!mayGrantOwnerRole({ accountId: user.id, ownerId: issue.userId, role: null })) return { error: 'memberOwnerOnly' }
    if (memberId === issue.userId) return { error: 'validationGeneric' }
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      const [updated] = await tx.update(issueMembers).set({ role })
        .where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, issue.userId), eq(issueMembers.memberId, memberId)))
        .returning({ memberId: issueMembers.memberId })
      if (!updated) return { error: 'memberNotFound' }
      await issueMembersChanged(tx, id)
      return { success: true as const }
    }))
  })
}

/**
 * Mutes or unmutes a member's notifications for this task. A member changes
 * their own; only the task's owner mutes somebody else (ALE-29).
 */
export async function setMemberSubscribed(id: string, memberId: string, subscribed: boolean): Promise<ActionResult<{ success: true }>> {
  return runAction(async () => {
    const { issue, user } = await requireIssueAccess(id)
    // Anyone may read for themselves through the task; only its owner changes another member.
    if (!maySetSubscription({ accountId: user.id, ownerId: issue.userId, role: null }, memberId)) return { error: 'memberOwnerOnly' }
    if (!mayMuteMember(memberId, issue.userId)) return { error: 'validationGeneric' }
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canReadContent' }, async (_workspace, tx) => {
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, issue.userId))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      const [updated] = await tx.update(issueMembers).set({ subscribed })
        .where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, issue.userId), eq(issueMembers.memberId, memberId)))
        .returning({ memberId: issueMembers.memberId })
      if (!updated) return { error: 'memberNotFound' }
      await issueMembersChanged(tx, id)
      return { success: true as const }
    })
  })
}

export async function removeMember(id: string, memberId: string): Promise<ActionResult<{ success: true }>> {
  return runAction(async () => {
    const { issue, user } = await requireIssueAccess(id)
    if (issue.userId !== user.id) return { error: 'memberOwnerOnly' }
    await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      const [latest] = await tx.select().from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(latest, user.id, issue.scopeVersion, issue.workspaceId)
      const removed = await tx.delete(issueMembers).where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, user.id), eq(issueMembers.memberId, memberId))).returning({ memberId: issueMembers.memberId })
      if (removed.length) await issueMembersChanged(tx, id)
      const metadata = readIssueMetadata(latest.content)
      if (metadata.assignee?.kind === 'member' && metadata.assignee.id === memberId) {
        const [saved] = await tx.update(issues).set({ content: withIssueMetadata(latest.content, { ...metadata, assignee: null }), revision: latest.revision + 1, updatedAt: new Date() }).where(and(eq(issues.id, id), eq(issues.userId, user.id))).returning()
        ;(await import('@/lib/coding-workspace/review-sessions')).reviewTaskChanged(tx, latest, saved)
        await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: id, userId: user.id, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...activityActor(user.id) })
        await issueListChanged(tx, id)
      }
    }))
    return { success: true }
  })
}
