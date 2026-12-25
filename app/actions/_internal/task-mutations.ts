import { createHash } from 'node:crypto'
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { JSONContent } from '@tiptap/react'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionErrorCode, ActionResult } from '@/lib/action-result'
import { activityActor } from '@/lib/activity-actor'
import { enrichActivityActors, issueVersionActor } from '@/lib/activity-actor-server'
import { reviewTaskChanged } from '@/lib/coding-workspace/review-sessions'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { issueStatusEvent } from '@/lib/coordinator-events'
import { coordinatorBot } from '@/lib/coordinator/coordinator-bot'
import { db } from '@/lib/db'
import { queryVersion } from '@/lib/db/query-version'
import { agents, issueDocuments, issues, issueVersions, users } from '@/lib/db/schema'
import { requireIssueAccess, requireIssueAccessWithoutBody, requireUser } from '@/lib/issue-access'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { ISSUE_PRIORITY_CODES, ISSUE_STATUS_CODES, type IssueStatus } from '@/lib/issue-meta'
import { readIssueMetadata, withIssueMetadata } from '@/lib/issue-metadata'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction, withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { readIssueState } from '@/lib/issue-states-store'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { changedListIds, readListPositions, type ListPosition } from '@/lib/list-poll'
import { issueRelationsChanged } from '@/lib/live/issue-detail'
import { issueListChanged } from '@/lib/live/lists'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import type { ThreadRecord } from '@/lib/rich-text/comments-model'
import { ISSUE_ACTIVITY_PAGE_SIZE, taskActivityVersions } from '@/lib/task-activity-versions'
import type { BlockFlag } from '@/lib/task-blocked'
import { referencedTaskFileIds } from '@/lib/task-comments/document'
import { syncTaskInlineFileReferences } from '@/lib/task-comments/save-effects'
import { issueView, taskIdentifiers } from '@/lib/task-identifier-server'
import { requireTaskWorkspace, taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { loadWorkspaceContext } from '@/lib/workspace-access'

type IssueRow = typeof issues.$inferSelect
export type IssueView = Awaited<ReturnType<typeof issueView<IssueRow>>> & { canSteer?: boolean; readOnlyDiscussions?: ThreadRecord[] }

/** `stateId` picks one of the workspace's states (lib/issue-states.ts) whose category is `status`; without it a status change takes the category's default. */
export type SaveIssueInput = { id?: string; revision?: number; workspaceId?: string; title: string; content: JSONContent; status: string; stateId?: string | null; priority: string }
/** A workspace state chosen by the person (moveIssue); its category is the status. */
type ChosenState = { id: string; category: IssueStatus }

const documentSchema = z.custom<JSONContent>(value => {
  if (!value || typeof value !== 'object' || (value as JSONContent).type !== 'doc') return false
  return JSON.stringify(value).length <= 250000
})

export const issueInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: documentSchema,
  status: z.enum(ISSUE_STATUS_CODES),
  priority: z.enum(ISSUE_PRIORITY_CODES),
})

function validationCode(error: z.ZodError): ActionErrorCode {
  const field = error.issues[0]?.path[0]
  if (field === 'title') return 'validationTitleRequired'
  if (field === 'content') return 'validationDocument'
  return 'validationGeneric'
}

const { content: _issueBody, ...issueSummaryColumns } = getTableColumns(issues)

export async function pollIssueDetail(id: string, known?: string) {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  if (!issue.issuedIdentifier) await taskIdentifiers([{ id: issue.id, ownerId: issue.userId, scope: issue.scope }])
  return withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ ...issueSummaryColumns, canSteer: resourceAccessPredicate(user.id, issues.workspaceId, 'task', issues.id, 'canSteer'), content: issueAttrsContent, bodyVersion: sql<string>`md5(${issues.content}::text)` }).from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    // Same unavailable task as the entry ACL, when deletion committed before
    // this lock. A cursor never turns a deleted task into an unchanged result.
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    const summary = await issueView(locked, tx)
    const version = createHash('sha256').update(JSON.stringify([user.id, summary])).digest('hex').slice(0, 32)
    if (known === version) return { viewerId: user.id, version, unchanged: true as const }
    const [body] = await tx.select({ content: issues.content }).from(issues).where(eq(issues.id, id))
    const { bodyVersion: _bodyVersion, ...view } = summary
    if (!view.canSteer) {
      // A reader may view discussions without sending the editor's initial Yjs seed or an update.
      const [document] = await tx.select({ state: issueDocuments.state }).from(issueDocuments)
        .where(and(eq(issueDocuments.issueId, id), eq(issueDocuments.userId, issue.userId)))
      const { loadIssueDocument, readIssueThreads } = await import('@/lib/task-comments/issue-document')
      const doc = document ? loadIssueDocument(document.state, body.content) : null
      try { return { viewerId: user.id, version, issue: { ...view, content: body.content, readOnlyDiscussions: doc ? readIssueThreads(doc) : [] } } }
      finally { doc?.destroy() }
    }
    return { viewerId: user.id, version, issue: { ...view, content: body.content } }
  })
}

export async function readIssue(id: string) {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  if (!issue.issuedIdentifier) await taskIdentifiers([{ id: issue.id, ownerId: issue.userId, scope: issue.scope }])
  return withIssueReadTransaction(async tx => {
    const [locked] = await tx.select().from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    return issueView(locked, tx)
  })
}

export async function persistIssue(input: SaveIssueInput, block?: BlockFlag, state?: ChosenState): Promise<ActionResult<{ issue: IssueView }>> {
  return runAction(async () => {
    const user = await requireUser()
    const userId = user.id
    const parsed = issueInputSchema.safeParse(input)
    if (!parsed.success) return { error: validationCode(parsed.error) }
    if (input.stateId != null && !z.uuid().safeParse(input.stateId).success) return { error: 'issueStateNotFound' }
    let id: string | undefined
    if (input.id) {
      const parsedId = z.uuid().safeParse(input.id)
      if (!parsedId.success) return { error: 'issueNotFound' }
      id = parsedId.data
    }
    const existing = id ? (await requireIssueAccess(id)).issue : null
    const pinnedWorkspaceId = taskReaderScope(user).workspaceId
    const context = pinnedWorkspaceId
      ? { workspace: await requireTaskWorkspace(user, input.workspaceId ?? pinnedWorkspaceId) }
      : await loadWorkspaceContext(input.workspaceId, user)
    if (existing && existing.workspaceId !== context.workspace.id) throw new ActionFailureError('workspaceAccessDenied')
    const ownerId = existing?.userId ?? userId
    const observedScopeVersion = existing?.scopeVersion ?? null
    if (input.id && (!Number.isInteger(input.revision) || (input.revision ?? 0) < 1)) return { error: 'issueRevisionInvalid' }
    // Status events stay in the task's stored tenant, including shared tasks.
    const coordinator = existing && parsed.data.status !== undefined && existing.status !== parsed.data.status ? (await coordinatorBot(ownerId, context.workspace.id, { backfill: false })).botId : null
    try {
      const save = () => db.transaction(async tx => {
        if (!id) {
          const issue = await createIssueForUserInTransaction(tx, userId, parsed.data, activityActor(userId), { workspaceId: context.workspace.id })
          return issue ? { issue } : { error: 'issueCreateFailed' }
        }
        const [latest] = await tx.select().from(issues).where(and(eq(issues.id, id), eq(issues.userId, ownerId))).for('update')
        if (!latest) return { error: 'issueNotFound' }
        requireLockedIssueScope(latest, userId, observedScopeVersion!, context.workspace.id)
        const content = block ? withIssueMetadata(latest.content, { ...readIssueMetadata(latest.content), block }) : latest.content
        const picked = state ?? (input.stateId ? await readIssueState(tx, context.workspace.id, input.stateId) : null)
        if (input.stateId && (!picked || picked.category !== parsed.data.status)) return { error: 'issueStateNotFound' }
        // A chosen state writes both columns, so triggers keyed on `status` (review sessions) still fire.
        const chosen = picked ? { stateId: picked.id, status: picked.category } : {}
        const [issue] = await tx.update(issues).set({ ...parsed.data, ...chosen, content, revision: input.revision! + 1, updatedAt: new Date() }).where(and(eq(issues.id, id), eq(issues.userId, ownerId), eq(issues.revision, input.revision!))).returning()
        const changed = issue && coordinator && issueStatusEvent(latest, issue, coordinator)
        if (changed) await recordCoordinatorEvent(tx, changed)
        if (!issue) return { error: 'issueStale' }
        reviewTaskChanged(tx, latest, issue)
        const actor = await issueVersionActor(tx, userId, id, context.workspace.id)
        await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: id, userId: ownerId, revision: issue.revision, title: issue.title, content: issue.content, status: issue.status, priority: issue.priority, ...actor })
        // A saved (or restored) description keeps the inline files it names; comments' files are the document's to track.
        await syncTaskInlineFileReferences(tx, id, referencedTaskFileIds(issue.content as JSONContent, []), { onlyAdd: true })
        await issueListChanged(tx, id, latest.title !== issue.title)
        // Title, status and priority show in every connected task's relations panel.
        await issueRelationsChanged(tx, [id])
        return { issue: await issueView(issue, tx) }
      })
      return existing ? await withIssueWorkspace(user, context.workspace.id, { issueId: existing.id, action: 'canSteer' }, save) : await withTaskWorkspace(user, context.workspace.id, save)
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      console.error('Failed to save issue', error instanceof Error ? error.message : 'database error')
      return { error: 'issueSaveFailed' }
    }
  })
}

export async function readIssueVersionSummaries(id: string, known?: string, previous?: readonly ListPosition[]) {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  const held = readListPositions(previous, 5000)
  const result = await withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ userId: issues.userId, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion, content: issueAttrsContent }).from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    // The same deleted-task refusal as pollIssue, after taking the shared lock.
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    const summaries = taskActivityVersions(tx, id, issue.userId)
    const signatures = tx.select({ id: summaries.id, revision: summaries.revision, item: sql`to_jsonb(activity_versions)`.as('item'), actor: sql`jsonb_build_array(
      (select jsonb_build_array(${users.name}, ${users.image}) from ${users} where ${users.id}=${summaries.actorId} and ${summaries.actorType}='user'),
      (select ${agents.harness} from ${agents} where ${agents.id}::text=${summaries.actorId} and ${agents.userId}=${issue.userId} and ${summaries.actorType}='agent')
    )`.as('actor') }).from(summaries)
    const signature = await queryVersion(signatures, tx)
    const version = createHash('sha256').update(JSON.stringify([user.id, id, issue.scopeVersion, signature])).digest('hex').slice(0, 32)
    if ((previous === undefined || held !== undefined) && known === version) return { version, unchanged: true as const }
    const signed = signatures.as('activity_signatures')
    const positions = await tx.select({ id: signed.id, version: sql<string>`md5(to_jsonb(activity_signatures)::text)` }).from(signed).orderBy(desc(signed.revision), desc(signed.id))
    const ids = changedListIds(positions, held)
    const rows = ids.length ? await tx.select().from(summaries).where(inArray(summaries.id, ids)).orderBy(desc(summaries.revision), desc(summaries.id)) : []
    return { version, positions, rows, ...(held ? { delta: true as const } : {}) }
  })
  if (result.unchanged === true) return { viewerId: user.id, snapshot: result }
  const { rows, ...snapshot } = result
  return { viewerId: user.id, snapshot: { ...snapshot, items: await enrichActivityActors(rows, issue.userId) } }
}

export async function readIssueActivityPage(id: string, known?: string) {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  const result = await withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ userId: issues.userId, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion, revision: issues.revision, content: issueAttrsContent }).from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    // Keep polling bounded: the issue revision is the change sequence, while actor
    // details in the visible page keep profile renames from leaving stale labels.
    const baseVersion = [user.id, id, issue.scopeVersion, locked.revision]
    // Keep 100 visible rows, a private predecessor for the oldest row's
    // transition, and one further row to decide whether another page exists.
    const windowed = taskActivityVersions(tx, id, issue.userId, { limit: ISSUE_ACTIVITY_PAGE_SIZE + 1 })
    const rows = await tx.select().from(windowed).orderBy(desc(windowed.revision), desc(windowed.id))
    const hasMore = rows.length > ISSUE_ACTIVITY_PAGE_SIZE
    return { baseVersion, hasMore, rows: rows.slice(0, ISSUE_ACTIVITY_PAGE_SIZE), predecessor: rows[ISSUE_ACTIVITY_PAGE_SIZE] ?? null }
  })
  const items = await enrichActivityActors(result.rows, issue.userId)
  const version = createHash('sha256').update(JSON.stringify([result.baseVersion, items.map(row => [row.id, row.actor])])).digest('hex').slice(0, 32)
  if (known === version) return { viewerId: user.id, snapshot: { version, unchanged: true as const } }
  const predecessor = result.predecessor ? (await enrichActivityActors([result.predecessor], issue.userId))[0] : null
  return { viewerId: user.id, snapshot: { version, hasMore: result.hasMore, items, predecessor } }
}

export async function readEarlierIssueActivity(id: string, beforeRevision: number, beforeId: string) {
  const parsed = z.object({ id: z.uuid(), beforeRevision: z.number().int().positive().safe(), beforeId: z.uuid() }).safeParse({ id, beforeRevision, beforeId })
  if (!parsed.success) return { error: 'validationGeneric' as const }
  const { issue, user } = await requireIssueAccessWithoutBody(parsed.data.id)
  const page = await withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ userId: issues.userId, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion, content: issueAttrsContent }).from(issues).where(eq(issues.id, parsed.data.id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    // Keep the same visible-page + predecessor + look-ahead contract.
    const windowed = taskActivityVersions(tx, parsed.data.id, issue.userId, { before: { revision: parsed.data.beforeRevision, id: parsed.data.beforeId }, limit: ISSUE_ACTIVITY_PAGE_SIZE + 1 })
    const rows = await tx.select().from(windowed).orderBy(desc(windowed.revision), desc(windowed.id))
    const hasMore = rows.length > ISSUE_ACTIVITY_PAGE_SIZE
    const items = await enrichActivityActors(rows.slice(0, ISSUE_ACTIVITY_PAGE_SIZE), issue.userId)
    const predecessorRow = rows[ISSUE_ACTIVITY_PAGE_SIZE]
    const predecessor = predecessorRow ? (await enrichActivityActors([predecessorRow], issue.userId))[0] : null
    const last = items.at(-1)
    return { items, hasMore, predecessor, cursor: hasMore && last ? { revision: last.revision, id: last.id } : null }
  })
  return { viewerId: user.id, page }
}
