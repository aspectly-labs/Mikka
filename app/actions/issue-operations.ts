'use server'

import { and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { getTranslations } from '@/lib/intl/i18n-server'
import { z } from 'zod'
import { ActionFailureError, runAction } from '@/lib/action-error'
import { WorkspaceError } from '@/lib/workspace-error'
import { db } from '@/lib/db'
import { issueListChanged } from '@/lib/live/lists'
import { reviewTaskChanged } from '@/lib/coding-workspace/review-sessions'
import { issueRelationsChanged, relationIds } from '@/lib/live/issue-detail'
import { issues, issueMembers, issueVersions } from '@/lib/db/schema'
import { requireIssueAccess, requireIssueAccessWithoutBody } from '@/lib/issue-access'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { issueVisibilityPredicate } from '@/lib/issue-visibility-policy'
import { issueView, syncWorkspaceTaskPrefix, taskIdentifiers } from '@/lib/task-identifier-server'
import { issueRestoreDeadline, readIssueMetadata, withIssueDeletion, withIssueMetadata, withNewIssueMetadata, type IssueMetadata } from '@/lib/issue-metadata'
import { copyableTaskLabelReferences, invalidTaskLabelReference } from '@/lib/task-labels/references'
import { allocateIssueNumbers } from '@/lib/issue-numbering'
import { createsIssueCycle } from '@/lib/issue-relations'
import { activityActor } from '@/lib/activity-actor'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction, withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { taskFileNodeIds } from '@/lib/task-comments/document'
import type { JSONContent } from '@tiptap/core'

const relationSchema = z.object({ id: z.uuid(), revision: z.number().int().positive(), targetId: z.uuid().nullable(), kind: z.enum(['parent', 'child', 'related', 'blockedBy', 'blocks', 'duplicate']), remove: z.boolean().default(false) })


/** The task's relations panel and subtasks: the task itself and the tasks it links to or that link to it. */
export async function listIssueConnections(id: string) {
  return issueConnections(id, 'linked')
}

/**
 * `linked`: only the task, the tasks its metadata names (parent, blocked by,
 * related, duplicate of) and the tasks whose metadata names it, found in SQL;
 * every other task of the owner stays in Postgres. `all`: every task of the
 * owner, for copying a whole subtask tree.
 */
type ConnectionAccess = { issue: Pick<typeof issues.$inferSelect, 'id' | 'userId' | 'workspaceId' | 'ownershipState' | 'scopeVersion' | 'content'>;
  user: Awaited<ReturnType<typeof requireIssueAccess>>['user']; teamId: string | null }
async function issueConnections(id: string, reach: 'linked' | 'all', known?: ConnectionAccess) {
  const { issue, user, teamId } = known ?? await requireIssueAccessWithoutBody(id, { projection: 'lock' })
  return withIssueReadTransaction(async tx => {
  const [locked] = await tx.select({ workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion, content: issueAttrsContent }).from(issues).where(eq(issues.id, id)).for('share')
  requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
  await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
  let related: SQL | undefined
  if (reach === 'linked') {
    const own = readIssueMetadata(locked.content)
    const named = [...new Set([own.parentId, own.duplicateOfId, ...own.blockedByIds, ...own.relatedIds].filter((value): value is string => !!value))]
    // Both metadata keys (readIssueMetadata reads `mikka`, else the pre-rename `orvilo`): a superset, narrowed by the same JS filters.
    const namesTask = (key: 'mikka' | 'orvilo') => {
      const metadata = sql`${issues.content}->'attrs'->${sql.raw(`'${key}'`)}`
      return sql`(${metadata}->>'parentId' = ${id} or ${metadata}->'blockedByIds' ? ${id} or ${metadata}->'relatedIds' ? ${id})`
    }
    related = or(eq(issues.id, id), named.length ? inArray(issues.id, named) : undefined, namesTask('mikka'), namesTask('orvilo'))
  }
  // Only each row's metadata is used: read the body's attrs, never every task's whole body.
  // Reuse the locked task's freshly checked tenant; team links only name rows.
  const rows = await tx.select({ id: issues.id, ownerId: issues.userId, issuedIdentifier: issues.issuedIdentifier, title: issues.title, status: issues.status, priority: issues.priority, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion, revision: issues.revision, content: issueAttrsContent, createdAt: issues.createdAt }).from(issues)
    .where(and(eq(issues.userId, issue.userId), related, issueVisibilityPredicate(user.id, { allowedIds: [], workspaceIds: [issue.workspaceId!] }))).orderBy(desc(issues.updatedAt))
  const live = rows.filter(row => !readIssueMetadata(row.content).deletedAt)
  // The entry lookup is complete for this one task. Its missing link is only
  // a same-operation naming fact; larger relation sets need their full read.
  const knownTeams = reach === 'linked' && !teamId && live.length === 1 && live[0].id === id
    ? new Map<string, { key: string; number: number }>() : undefined
  // The private whole-owner copy consumes structure only; labels belong to the public linked view.
  const identifiers = reach === 'linked'
    ? await taskIdentifiers(live.map(row => ({ id: row.id, ownerId: row.ownerId, scope: row.scope,
      number: readIssueMetadata(row.content).number, issuedIdentifier: row.issuedIdentifier })), tx, knownTeams)
    : new Map<string, string | null>()
  return live.map(({ content, issuedIdentifier: _issuedIdentifier, ...row }) => ({ ...row, identifier: identifiers.get(row.id) ?? null, metadata: readIssueMetadata(content) }))
  })
}

export async function updateIssueRelation(input: z.input<typeof relationSchema>) {
  return runAction(async () => {
    const parsed = relationSchema.safeParse(input)
    if (!parsed.success) return { error: 'issueRelationInvalid' }
    const value = parsed.data
    const { issue, user } = await requireIssueAccess(value.id)
    const target = value.targetId ? (await requireIssueAccess(value.targetId)).issue : null
    if (target?.id === issue.id) return { error: 'issueSelfLink' }
    if (target && target.workspaceId !== issue.workspaceId) return { error: 'issueTargetUnavailable' }
    if (target && target.userId !== issue.userId) return { error: 'issueCrossOwner' }
    if (!target && value.kind !== 'parent') return { error: 'issueTargetRequired' }
    try {
      const result = await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canSteer', relatedIssueIds: target ? [target.id] : [] }, () => db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${issue.userId}, 0))`)
        // The owner advisory lock serializes graph edits, including disjoint edges
        // that would jointly close a cycle. Only the two rows we may update need
        // row locks; the rest of the graph is an ordinary MVCC read.
        const rows = await tx.select().from(issues).where(and(eq(issues.userId, issue.userId), inArray(issues.id, [issue.id, ...(target ? [target.id] : [])]))).orderBy(issues.id).for('update')
        const current = rows.find(row => row.id === issue.id)
        const other = rows.find(row => row.id === target?.id)
        requireLockedIssueScope(current, user.id, issue.scopeVersion, issue.workspaceId)
        if (target) requireLockedIssueScope(other, user.id, target.scopeVersion, target.workspaceId)
        if (!current || current.revision !== value.revision || readIssueMetadata(current.content).deletedAt) return { error: 'issueOutdated' }
        if (target && (!other || readIssueMetadata(other.content).deletedAt)) return { error: 'issueTargetUnavailable' }
        const graphRows = value.kind !== 'related' && !value.remove && other
          ? await tx.select({ id: issues.id, content: issueAttrsContent }).from(issues).where(eq(issues.userId, issue.userId))
          : []
        const metadata = readIssueMetadata(current.content)
        const targetMetadata = other ? readIssueMetadata(other.content) : null
        const patches = new Map<string, { metadata: IssueMetadata; status?: string }>()
        const update = (id: string, patch: Partial<IssueMetadata>, status?: string) => {
          const row = rows.find(row => row.id === id)!
          patches.set(id, { metadata: { ...readIssueMetadata(row.content), ...patches.get(id)?.metadata, ...patch }, status })
        }
        const toggle = (ids: string[], id: string) => value.remove ? ids.filter(item => item !== id) : [...new Set([...ids, id])]
        if (value.kind === 'parent' || value.kind === 'child') {
          const child = value.kind === 'child' ? other! : current
          const parentId = value.remove || !other ? null : value.kind === 'child' ? current.id : other.id
          const graph = new Map(graphRows.map(row => [row.id, readIssueMetadata(row.content).parentId ? [readIssueMetadata(row.content).parentId!] : []]))
          if (parentId && createsIssueCycle(child.id, [parentId], graph)) return { error: 'issueParentCycle' }
          update(child.id, { parentId })
        } else if (value.kind === 'related') {
          update(current.id, { relatedIds: toggle(metadata.relatedIds, other!.id) })
          update(other!.id, { relatedIds: toggle(targetMetadata!.relatedIds, current.id) })
        } else if (value.kind === 'duplicate') {
          if (!value.remove && createsIssueCycle(current.id, [other!.id], new Map(graphRows.map(row => [row.id, readIssueMetadata(row.content).duplicateOfId ? [readIssueMetadata(row.content).duplicateOfId!] : []])))) return { error: 'issueDuplicateCycle' }
          update(current.id, { duplicateOfId: value.remove ? null : other!.id }, value.remove ? 'todo' : 'duplicate')
        } else {
          const blocked = value.kind === 'blocks' ? other! : current
          const blocker = value.kind === 'blocks' ? current : other!
          const blockedMetadata = readIssueMetadata(blocked.content)
          const next = toggle(blockedMetadata.blockedByIds, blocker.id)
          const graph = new Map(graphRows.map(row => [row.id, readIssueMetadata(row.content).blockedByIds]))
          if (!value.remove && createsIssueCycle(blocked.id, next, graph)) return { error: 'issueBlockCycle' }
          update(blocked.id, { blockedByIds: next })
        }
        if (!patches.has(current.id)) update(current.id, {})
        if ([...patches.values()].some(patch => patch.metadata.blockedByIds.length > 100 || patch.metadata.relatedIds.length > 100)) return { error: 'issueRelationLimit' }
        const patchEntries = [...patches.entries()].map(([id, patch]) => {
          const row = rows.find(item => item.id === id)!
          return { id, row, content: withIssueMetadata(row.content, patch.metadata), status: patch.status ?? row.status, revision: row.revision + 1 }
        })
        const now = new Date()
        const savedRows = patchEntries.length === 1
          ? await tx.update(issues)
              .set({ content: patchEntries[0].content, status: patchEntries[0].status, revision: patchEntries[0].revision, updatedAt: now })
              .where(and(eq(issues.id, patchEntries[0].id), eq(issues.userId, issue.userId)))
              .returning()
          : await tx.update(issues)
              .set({
                content: sql`case ${sql.join(patchEntries.map(entry => sql`when ${issues.id} = ${entry.id}::uuid then ${JSON.stringify(entry.content)}::jsonb`), sql` `)} else ${issues.content} end`,
                status: sql`case ${sql.join(patchEntries.map(entry => sql`when ${issues.id} = ${entry.id}::uuid then ${entry.status}`), sql` `)} else ${issues.status} end`,
                revision: sql`${issues.revision} + 1`,
                updatedAt: now,
              })
              .where(and(inArray(issues.id, patchEntries.map(entry => entry.id)), eq(issues.userId, issue.userId)))
              .returning()
        const rowsById = new Map(rows.map(row => [row.id, row]))
        let savedCurrent = current
        for (const saved of savedRows) {
          reviewTaskChanged(tx, rowsById.get(saved.id)!, saved)
          if (saved.id === current.id) savedCurrent = saved
        }
        if (savedRows.length) {
          await tx.insert(issueVersions).values(savedRows.map(saved => ({
            id: crypto.randomUUID(), issueId: saved.id, userId: issue.userId, revision: saved.revision,
            title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...activityActor(user.id),
          })))
        }
        for (const saved of savedRows) await issueListChanged(tx, saved.id)
        // Both ends, and any task an edit disconnected (its old parent): their lists change.
        await issueRelationsChanged(tx, [...patches.keys()].flatMap(id => [id, ...relationIds(rows.find(row => row.id === id)!.content)]))
        return { issue: await issueView(savedCurrent, tx) }
      }))
      return result
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      return { error: 'issueRelationSaveFailed' }
    }
  })
}

export async function createLinkedIssue(input: { id: string; revision: number; kind: 'child' | 'duplicate'; title?: string; includeSubissues?: boolean }) {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), revision: z.number().int().positive(), kind: z.enum(['child', 'duplicate']), title: z.string().trim().min(1).max(200).optional(), includeSubissues: z.boolean().optional() }).safeParse(input)
    if (!parsed.success) return { error: 'issueTitleInvalid' }
    const t = await getTranslations('IssueDetail')
    const access = await requireIssueAccessWithoutBody(input.id, { projection: 'lock' })
    const { issue, user } = access
    if (!issue.workspaceId || issue.ownershipState !== 'bound') throw new ActionFailureError('workspaceAccessDenied')
    const connected = input.includeSubissues ? await issueConnections(issue.id, 'all', access) : []
    const descendants = new Set([issue.id])
    for (let size = -1; size !== descendants.size;) {
      size = descendants.size
      for (const row of connected) if (row.metadata.parentId && descendants.has(row.metadata.parentId)) descendants.add(row.id)
    }
    const accessible = connected.filter(row => row.id !== issue.id && descendants.has(row.id))
    try {
      const result = await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: input.kind === 'child' ? 'canSteer' : 'canReadContent', relatedIssueIds: accessible.map(row => row.id) }, async (workspace, tx) => {
        for (const owner of [...new Set([issue.userId, user.id])].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${owner}, 0))`)
        const sources = await tx.select().from(issues).where(and(inArray(issues.id, [issue.id, ...accessible.map(row => row.id)]), eq(issues.userId, issue.userId))).orderBy(issues.id).for('update')
        const source = sources.find(row => row.id === issue.id)
        requireLockedIssueScope(source, user.id, issue.scopeVersion, issue.workspaceId)
        if (!source || source.revision !== input.revision || readIssueMetadata(source.content).deletedAt) return { error: 'issueOutdated' }
        const metadata = readIssueMetadata(source.content)
        const child = input.kind === 'child'
        if (child && !parsed.data.title) return { error: 'issueChildTitleRequired' }
        const ownerId = child ? source.userId : user.id
        // The metadata lookup is a candidate set, not authority. Lock source
        // bodies once, then rebuild the still-valid subtree in parent order.
        const originals: typeof sources = []
        const queue = [source.id], seen = new Set(queue)
        if (!child && input.includeSubissues) while (queue.length) {
          const parentId = queue.shift()!
          for (const original of sources) {
            if (seen.has(original.id)) continue
            const observed = accessible.find(row => row.id === original.id)
            const current = readIssueMetadata(original.content)
            if (!observed || original.workspaceId !== workspace.id || original.ownershipState !== 'bound'
              || original.scopeVersion !== observed.scopeVersion || current.deletedAt || current.parentId !== parentId) continue
            originals.push(original); seen.add(original.id); queue.push(original.id)
          }
        }
        // Inline files are owned and retired per task. A duplicate needs independent
        // file objects to preserve the description and its download authorization.
        if (!child && [source, ...originals].some(task => taskFileNodeIds(task.content as JSONContent).size)) {
          return { error: 'taskInlineFilesDuplicateUnavailable' as const }
        }
        const ownership = { workspaceId: workspace.id, ownershipState: 'bound' as const, scope: workspace.kind === 'personal' ? 'personal' as const : 'workspace' as const, scopeSetBy: 'user' as const, linearSyncPolicy: 'disabled' as const, linearSyncBlocked: true }
        // Lock the workspace counter before the owner counter — every other
        // writer (issue-create, the insert allocator) takes them in that order.
        if (ownership.scope === 'workspace') await syncWorkspaceTaskPrefix(workspace.id, tx)
        const number = await allocateIssueNumbers(tx, ownerId, originals.length + 1)
        const childMetadata = originals.map(original => readIssueMetadata(original.content))
        const [copiedLabels, ...copiedChildLabels] = await copyableTaskLabelReferences(tx, workspace.id, [metadata, ...childMetadata])
        const newMetadata = { ...metadata, ...copiedLabels, number, parentId: child ? source.id : null, blockedByIds: [], relatedIds: [], duplicateOfId: null, favoriteUserIds: [], subscriberUserIds: [], deletedAt: null, assignee: child || source.userId === user.id ? metadata.assignee : null, delegate: child || source.userId === user.id ? metadata.delegate : null }
        const body = child ? { type: 'doc', content: [{ type: 'paragraph' }] } : source.content
        const [created] = await tx.insert(issues).values({ id: crypto.randomUUID(), userId: ownerId, ...ownership, title: parsed.data.title ?? t('defaultDuplicateTitle', { title: source.title.slice(0, 195) }), content: withNewIssueMetadata(body, newMetadata), status: 'todo', priority: source.priority, revision: 1 }).returning()
        const versions: typeof issueVersions.$inferInsert[] = [{ id: crypto.randomUUID(), issueId: created.id, userId: ownerId, revision: 1, title: created.title, content: created.content, status: created.status, priority: created.priority, ...activityActor(user.id) }]
        const policies: Array<{ id: string; parentId: string | null }> = [{ id: created.id, parentId: child ? source.id : null }]
        await issueListChanged(tx, created.id)
        await issueRelationsChanged(tx, [created.id, source.id])
        if (child) {
          const members = await tx.select({ memberId: issueMembers.memberId }).from(issueMembers).where(and(eq(issueMembers.issueId, source.id), eq(issueMembers.userId, source.userId)))
          if (members.length) await tx.insert(issueMembers).values(members.map(member => ({ issueId: created.id, userId: ownerId, memberId: member.memberId })))
        } else if (input.includeSubissues && originals.length) {
          const mapping = new Map([[source.id, created.id]])
          const copyValues: Array<typeof issues.$inferInsert> = []
          for (const [index, original] of originals.entries()) {
            const currentMetadata = childMetadata[index]
            const parentId = currentMetadata.parentId!
            const id = crypto.randomUUID()
            const mappedParentId = mapping.get(parentId)!
            const copyMetadata = { ...currentMetadata, ...copiedChildLabels[index], number: number + index + 1, parentId: mappedParentId, blockedByIds: [], relatedIds: [], duplicateOfId: null, favoriteUserIds: [], subscriberUserIds: [], deletedAt: null, assignee: source.userId === user.id ? currentMetadata.assignee : null, delegate: source.userId === user.id ? currentMetadata.delegate : null }
            copyValues.push({ id, userId: ownerId, ...ownership, title: original.title, content: withNewIssueMetadata(original.content, copyMetadata), status: 'todo', priority: original.priority, revision: 1 })
            policies.push({ id, parentId: mappedParentId })
            mapping.set(original.id, id)
          }
          // Batch subtree inserts in one statement; triggers populate stored values returned for versions.
          const copies = await tx.insert(issues).values(copyValues)
            .returning({ id: issues.id, title: issues.title, content: issues.content, status: issues.status, priority: issues.priority })
          for (const copy of copies) {
            versions.push({ id: crypto.randomUUID(), issueId: copy.id, userId: ownerId, revision: 1, title: copy.title, content: copy.content, status: copy.status, priority: copy.priority, ...activityActor(user.id) })
            await issueListChanged(tx, copy.id)
          }
        }
        // All copies become private before this transaction can commit. A new
        // child intersects the source Task; a duplicated root retains its
        // source ancestor, including a Private Project or Task parent.
        await tx.execute(sql`update resource_access_policies p set visibility=${child && workspace.kind === 'team' ? 'shared' : 'private'},
          "parentKind"=case when v."parentId" is not null then 'task' else s."parentKind" end,
          "parentId"=coalesce(v."parentId",s."parentId")
          from jsonb_to_recordset(${JSON.stringify(policies)}::jsonb) v(id uuid,"parentId" uuid),resource_access_policies s
          where p.kind='task' and p.id=v.id and s.kind='task' and s.id=${source.id}::uuid`)
        await tx.insert(issueVersions).values(versions)
        return { issue: await issueView(created, tx) }
      })
      return result
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      if (invalidTaskLabelReference(error)) return { error: 'issueMetadataInvalid' }
      return { error: 'issueCreateFailed' }
    }
  })
}

export async function toggleIssuePreference(input: { id: string; kind: 'favorite' | 'subscribe'; enabled?: boolean }) {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), kind: z.enum(['favorite', 'subscribe']), enabled: z.boolean().optional() }).safeParse(input)
    if (!parsed.success) return { error: 'issueOperationInvalid' }
    const { issue, user } = await requireIssueAccess(input.id)
    try {
      return await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canReadContent' }, () => db.transaction(async tx => {
        const [latest] = await tx.select().from(issues).where(and(eq(issues.id, issue.id), eq(issues.userId, issue.userId))).for('update')
        requireLockedIssueScope(latest, user.id, issue.scopeVersion, issue.workspaceId)
        if (!latest || readIssueMetadata(latest.content).deletedAt) return { error: 'issueUnavailable' }
        const metadata = readIssueMetadata(latest.content)
        const key = input.kind === 'favorite' ? 'favoriteUserIds' : 'subscriberUserIds'
        const ids = metadata[key]
        const current = ids.includes(user.id)
        const enabled = parsed.data.enabled ?? !current
        if (current === enabled) return { issue: await issueView(latest, tx) }
        metadata[key] = enabled ? [...ids, user.id] : ids.filter(id => id !== user.id)
        if (metadata[key].length > 200) return { error: 'issuePreferenceLimit' }
        const [saved] = await tx.update(issues).set({ content: withIssueMetadata(latest.content, metadata), revision: latest.revision + 1 }).where(and(eq(issues.id, issue.id), eq(issues.userId, issue.userId))).returning()
        await issueListChanged(tx, saved.id)
        return { issue: await issueView(saved, tx) }
      }))
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      return { error: 'generic' }
    }
  })
}

export async function getDeletedIssue(id: string) {
  try {
    const { issue, user } = await requireIssueAccess(id, true)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    const deletedAt = readIssueMetadata(issue.content).deletedAt
    if (issue.userId !== user.id || !deletedAt) return null
    return { id: issue.id, title: issue.title, deletedAt, canRestore: Date.now() <= issueRestoreDeadline(deletedAt) }
    // Access denials are the only expected failure; returning null for a
    // transient throw would cache "no access" in SWR and hide a recoverable
    // Restore card behind the generic unavailable page (#1966).
  } catch (error) { if (error instanceof ActionFailureError || error instanceof WorkspaceError) return null; throw error }
}

export async function setIssueDeleted(input: { id: string; revision?: number; restore?: boolean }) {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), revision: z.number().int().positive().optional(), restore: z.boolean().optional() }).safeParse(input)
    if (!parsed.success) return { error: 'issueOperationInvalid' }
    const { issue, user } = await requireIssueAccess(input.id, Boolean(input.restore))
    if (issue.userId !== user.id) return { error: 'issueOwnerOnly' }
    try {
      const result = await withIssueWorkspace(user, issue.workspaceId, { issueId: issue.id, action: 'canManageAccess' }, () => db.transaction(async tx => {
        const [latest] = await tx.select().from(issues).where(and(eq(issues.id, issue.id), eq(issues.userId, user.id))).for('update')
        requireLockedIssueScope(latest, user.id, issue.scopeVersion, issue.workspaceId)
        if (!latest || (!input.restore && latest.revision !== input.revision)) return { error: 'issueOutdated' }
        const metadata = readIssueMetadata(latest.content)
        if (input.restore && metadata.deletedAt && Date.now() > issueRestoreDeadline(metadata.deletedAt)) return { error: 'issueRestoreWindow' }
        const content = withIssueDeletion(latest.content, input.restore ? null : new Date().toISOString())
        const [saved] = await tx.update(issues).set({ content, revision: latest.revision + 1, updatedAt: new Date() }).where(and(eq(issues.id, issue.id), eq(issues.userId, user.id))).returning()
        reviewTaskChanged(tx, latest, saved)
        // Imported tombstones can predate cancellation on delete. Restoring
        // one must not reactivate an earlier decision to merge.
        if (!input.restore || metadata.deletedAt) {
          await tx.execute(sql`UPDATE thread_pull_merge_intents SET state='cancelled',"updatedAt"=now()
            WHERE "taskId"=${saved.id} AND "workspaceId"=${saved.workspaceId} AND state='armed'`)
        }
        await issueListChanged(tx, saved.id, true)
        await issueRelationsChanged(tx, [saved.id])
        return { issue: await issueView(saved, tx) }
      }))
      // A deleted task's running work stops now; nothing rechecks it later (decision 2026-11-17-2215).
      if (!input.restore && 'issue' in result) await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ issueId: issue.id })
      return result
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      return { error: 'issueDeleteFailed' }
    }
  })
}
