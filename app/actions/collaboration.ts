'use server'

import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import * as Y from 'yjs'
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import type { JSONContent } from '@tiptap/core'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { db, pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { documentChanged, documentLiveWorkspace } from '@/lib/live/panels'
import { issues, issueDocuments, issueMembers, issueVersions, users } from '@/lib/db/schema'
import { requireIssueAccess, requireIssueAccessWithoutBody } from '@/lib/issue-access'
import { readIssueMetadata, withIssueMetadata } from '@/lib/issue-metadata'
import { bindCommentAuthorship, snapshotCommentAuthorship } from '@/lib/task-comments/authorship'
import { activityActor } from '@/lib/activity-actor'
import { issueVersionActor } from '@/lib/activity-actor-server'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction, withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { readableIssueContentOnServer as readableIssueContent, serverIssueSchema } from '@/lib/issue-editor-schema-snapshot'
import { issueListChanged } from '@/lib/live/lists'
import { readDocumentThreads } from '@/lib/task-activity-wake'
import { recordTaskActivityWakes } from '@/lib/task-activity-wake-store'
import { issueMembersChanged } from '@/lib/live/issue-detail'
import { discussionSaveEffects } from '@/lib/task-comments/save-effects'
import { taskFileNodeIds } from '@/lib/task-comments/document'
import { issueView } from '@/lib/task-identifier-server'
import { mayGrantOwnerRole, mayManageMembers, mayMuteMember, maySetSubscription, type MembershipCaller } from '@/lib/issue-member-role'

const encodedState = z.string().max(1_400_000).regex(/^[A-Za-z0-9+/]*={0,2}$/)
const stateVersion = z.string().regex(/^[0-9a-f]{32}$/)
const restoreSchema = z.object({ versionId: z.uuid(), revision: z.number().int().positive(), documentVersion: stateVersion })
const syncSchema = z.object({ id: z.uuid(), vector: encodedState.optional(), update: encodedState.optional(), seed: encodedState.optional(), known: stateVersion.optional(), inlineFiles: z.literal(1).optional(), restore: restoreSchema.optional() })
type IssueRow = typeof issues.$inferSelect
type DocumentExchange = { update?: string; version: string; workspaceId: string | null; restored?: { versionId: string; issue: Awaited<ReturnType<typeof issueView<IssueRow>>> } }
/** The stored document's version: md5 of its state, as Postgres md5(state) computes it. */
const documentVersion = (state: string) => createHash('md5').update(state).digest('hex')
/**
 * Sync the task body. A poll with no local edits passes the version it last
 * received (`known`); while the stored document still has that version, the
 * answer carries the version and authorized live workspace, never the body or state.
 */
export async function exchangeDocument(input: z.infer<typeof syncSchema>): Promise<DocumentExchange> {
  const parsed = syncSchema.parse(input)
  const restore = parsed.restore
  if (restore && (parsed.update !== undefined || parsed.seed !== undefined || parsed.known !== undefined)) throw new ActionFailureError('validationGeneric')
  const { issue, user } = await requireIssueAccessWithoutBody(parsed.id)
  const workspaceId = await documentLiveWorkspace(pool, workspacePool, issue.id, user.id)
  if (parsed.known && !parsed.update) {
    const [current] = await db.select({ version: sql<string>`md5(${issueDocuments.state})` }).from(issueDocuments)
      .where(and(eq(issueDocuments.issueId, issue.id), eq(issueDocuments.userId, issue.userId))).limit(1)
    if (current?.version === parsed.known) {
      await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
      return { version: current.version, workspaceId }
    }
  }
  const writing = restore !== undefined || parsed.update !== undefined || parsed.seed !== undefined
  const exchange = (transaction: typeof db.transaction) => transaction(async tx => {
    const [locked] = await tx.select({ id: issues.id, userId: issues.userId, scopeVersion: issues.scopeVersion, workspaceId: issues.workspaceId, content: issues.content, title: issues.title, status: issues.status, priority: issues.priority, revision: issues.revision, issuedIdentifier: issues.issuedIdentifier, scope: issues.scope, linearSyncPolicy: issues.linearSyncPolicy, linearSyncBlocked: issues.linearSyncBlocked }).from(issues).where(and(eq(issues.id, issue.id), eq(issues.userId, issue.userId))).for('update')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    if (!writing) await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    const [stored] = await tx.select().from(issueDocuments).where(and(eq(issueDocuments.issueId, issue.id), eq(issueDocuments.userId, issue.userId))).limit(1)
    if (restore && (!stored || documentVersion(stored.state) !== restore.documentVersion || locked.revision !== restore.revision)) {
      throw new ActionFailureError('issueStale')
    }
    const doc = new Y.Doc()
    try {
      if (stored) Y.applyUpdate(doc, Buffer.from(stored.state, 'base64'))
      const commentAuthors = snapshotCommentAuthorship(doc)
      const threadsBefore = writing ? readDocumentThreads(doc) : []
      // The first exchange seeds from issues.content. If that content fails the editor schema, any seed is an
      // empty/lossy stand-in for it, so refuse instead of overwriting the body (the client stays read-only).
      if (!stored && !readableIssueContent(locked.content, issue.id)) throw new Error('document content invalid')
      if (!stored && parsed.seed) Y.applyUpdate(doc, Buffer.from(parsed.seed, 'base64'))
      else if (!stored) throw new Error('document not initialized')
      if (parsed.update) Y.applyUpdate(doc, Buffer.from(parsed.update, 'base64'))
      if (restore) {
        const [historical] = await tx.select({ content: issueVersions.content }).from(issueVersions).where(and(
          eq(issueVersions.id, restore.versionId), eq(issueVersions.issueId, issue.id), eq(issueVersions.userId, issue.userId),
        )).limit(1)
        if (!historical) throw new ActionFailureError('issueNotFound')
        const body = readableIssueContent(historical.content)
        if (!body) throw new ActionFailureError('validationGeneric')
        const fragment = doc.getXmlFragment('default')
        doc.transact(() => {
          fragment.delete(0, fragment.length)
          prosemirrorJSONToYXmlFragment(serverIssueSchema(), body, fragment)
        })
      }
      if (writing) bindCommentAuthorship(doc, commentAuthors, { id: user.id, name: user.name || user.email })
      // A pure read never normalizes persisted Y state as a side effect. Its
      // fresh membership check needs no WS lock while holding the APP row.
      const state = !writing && stored ? stored.state : Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
      if (state.length > 1_400_000) throw new Error('document exceeds 1 MB')
      const body = yXmlFragmentToProsemirrorJSON(doc.getXmlFragment('default')) as JSONContent
      const content = withIssueMetadata({ ...body, attrs: locked.content.attrs }, readIssueMetadata(locked.content))
      if (JSON.stringify(content).length > 250000) throw new Error('content exceeds size limit')
      const changed = writing && (!stored || state !== stored.state)
      let restored: DocumentExchange['restored']
      if (changed) {
        // Legacy editors omit atoms they cannot parse. Accept their other writes,
        // but require support for taskFile before saving a document that drops one.
        if (!parsed.inlineFiles && !restore) {
          const before = taskFileNodeIds(locked.content as JSONContent)
          const after = taskFileNodeIds(content)
          if ([...before].some(id => !after.has(id))) throw new ActionFailureError('taskInlineFilesEditorRequired')
        }
        const revision = restore ? locked.revision + 1 : undefined
        await tx.insert(issueDocuments).values({ issueId: issue.id, userId: issue.userId, state }).onConflictDoUpdate({ target: issueDocuments.issueId, set: { state, updatedAt: new Date() } })
        const write = tx.update(issues).set({ content, ...(revision !== undefined ? { revision } : {}), updatedAt: new Date() }).where(and(eq(issues.id, issue.id), eq(issues.userId, issue.userId)))
        if (restore && revision !== undefined) {
          const [saved] = await write.returning()
          if (!saved) throw new ActionFailureError('issueNotFound')
          const actor = await issueVersionActor(tx, user.id, issue.id, issue.workspaceId)
          await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: issue.id, userId: issue.userId,
            title: locked.title, status: locked.status, priority: locked.priority, content, revision, ...actor })
          restored = { versionId: restore.versionId, issue: await issueView(saved, tx) }
        } else await write
        await documentChanged(tx, issue.id)
        await issueListChanged(tx, issue.id)
        const threadsAfter = readDocumentThreads(doc)
        // A comment its author removed or deleted takes its reactions; inline files follow what still names them.
        await discussionSaveEffects(tx, issue.id, { content: locked.content as JSONContent, threads: threadsBefore }, { content, threads: threadsAfter })
        // Restore can bring back an old Bot chip. Only new activity wakes a Bot.
        if (!restore) await recordTaskActivityWakes(tx, { task: { id: locked.id, workspaceId: locked.workspaceId, title: locked.title, identifier: locked.issuedIdentifier },
          writer: { id: user.id, name: user.name }, before: { threads: threadsBefore, content: locked.content as JSONContent }, after: { threads: threadsAfter, content },
          version: documentVersion(state) })
      }
      return { version: documentVersion(state), update: Buffer.from(Y.encodeStateAsUpdate(doc, parsed.vector ? Buffer.from(parsed.vector, 'base64') : undefined)).toString('base64'), ...(restored ? { restored } : {}) }
    } finally { doc.destroy() }
  })
  const result = writing ? await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canSteer' }, () => exchange(db.transaction.bind(db))) : await exchange(withIssueReadTransaction)
  return { ...result, workspaceId }
}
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
    const parsed = z.email().max(254).safeParse(email.trim().toLowerCase())
    if (!parsed.success) return { error: 'memberInvalidEmail' }
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      // The task's owner always may invite; a member with the owner role may too (ALE-29).
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      if (!mayManageMembers(await callerFor(tx, id, user.id, issue.userId))) return { error: 'memberOwnerOnly' }
      const [member] = await tx.select({ id: users.id, name: users.name, email: users.email, image: users.image }).from(users).where(eq(users.email, parsed.data)).limit(1)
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
    const parsed = z.object({ memberId: z.string().min(1).max(128), role: z.enum(['owner', 'member']) }).safeParse({ memberId, role })
    if (!parsed.success) return { error: 'validationGeneric' }
    const { issue, user } = await requireIssueAccess(id)
    // Only the task's own owner hands out the role that can invite; a delegated
    // owner cannot create more owners.
    if (!mayGrantOwnerRole({ accountId: user.id, ownerId: issue.userId, role: null })) return { error: 'memberOwnerOnly' }
    if (parsed.data.memberId === issue.userId) return { error: 'validationGeneric' }
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      const [updated] = await tx.update(issueMembers).set({ role: parsed.data.role })
        .where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, issue.userId), eq(issueMembers.memberId, parsed.data.memberId)))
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
    const parsed = z.object({ memberId: z.string().min(1).max(128), subscribed: z.boolean() }).safeParse({ memberId, subscribed })
    if (!parsed.success) return { error: 'validationGeneric' }
    const { issue, user } = await requireIssueAccess(id)
    // Anyone may read for themselves through the task; only its owner changes another member.
    if (!maySetSubscription({ accountId: user.id, ownerId: issue.userId, role: null }, parsed.data.memberId)) return { error: 'memberOwnerOnly' }
    if (!mayMuteMember(parsed.data.memberId, issue.userId)) return { error: 'validationGeneric' }
    return withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canReadContent' }, async (_workspace, tx) => {
      const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(and(eq(issues.id, id), eq(issues.userId, issue.userId))).for('update')
      requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
      const [updated] = await tx.update(issueMembers).set({ subscribed: parsed.data.subscribed })
        .where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, issue.userId), eq(issueMembers.memberId, parsed.data.memberId)))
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
    const parsed = z.string().min(1).max(128).safeParse(memberId)
    if (!parsed.success) return { error: 'validationGeneric' }
    await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
      const [latest] = await tx.select().from(issues).where(and(eq(issues.id, id), eq(issues.userId, user.id))).for('update')
      requireLockedIssueScope(latest, user.id, issue.scopeVersion, issue.workspaceId)
      const removed = await tx.delete(issueMembers).where(and(eq(issueMembers.issueId, id), eq(issueMembers.userId, user.id), eq(issueMembers.memberId, parsed.data))).returning({ memberId: issueMembers.memberId })
      if (removed.length) await issueMembersChanged(tx, id)
      const metadata = readIssueMetadata(latest.content)
      if (metadata.assignee?.kind === 'member' && metadata.assignee.id === parsed.data) {
        const [saved] = await tx.update(issues).set({ content: withIssueMetadata(latest.content, { ...metadata, assignee: null }), revision: latest.revision + 1, updatedAt: new Date() }).where(and(eq(issues.id, id), eq(issues.userId, user.id))).returning()
        ;(await import('@/lib/coding-workspace/review-sessions')).reviewTaskChanged(tx, latest, saved)
        await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: id, userId: user.id, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...activityActor(user.id) })
        await issueListChanged(tx, id)
      }
    }))
    return { success: true }
  })
}
