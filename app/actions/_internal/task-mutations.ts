import { createHash } from 'node:crypto'
import { and, eq, getTableColumns, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { JSONContent } from '@tiptap/core'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionErrorCode, ActionResult } from '@/lib/action-result'
import { activityActor } from '@/lib/activity-actor'
import { enrichActivityActors, issueVersionActor } from '@/lib/activity-actor-server'
import { reviewTaskChanged } from '@/lib/coding-workspace/review-sessions'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { issueStatusEvent } from '@/lib/coordinator-events'
import { coordinatorBot } from '@/lib/coordinator/coordinator-bot'
import { db } from '@/lib/db'
import { issueDocuments, issues, issueVersions } from '@/lib/db/schema'
import { requireIssueAccess, requireIssueAccessWithoutBody, requireUser } from '@/lib/issue-access'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { ISSUE_PRIORITY_CODES, ISSUE_STATUS_CODES, type IssueStatus } from '@/lib/issue-meta'
import { readIssueMetadata, withIssueMetadata } from '@/lib/issue-metadata'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction, withIssueWorkspace } from '@/lib/issue-scope-authorization'
import { readIssueState } from '@/lib/issue-states-store'
import { issueAttrsContent } from '@/lib/issue-summary-columns'
import { issueRelationsChanged } from '@/lib/live/issue-detail'
import { issueListChanged } from '@/lib/live/lists'
import type { ThreadRecord } from '@/lib/task-discussion'
import { taskActivityVersions } from '@/lib/task-activity-versions'
import type { BlockFlag } from '@/lib/task-blocked'
import { referencedTaskFileIds } from '@/lib/task-comments/document'
import { syncTaskInlineFileReferences } from '@/lib/task-comments/save-effects'
import { taskFactories } from '@/lib/task-dispatches'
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

export type IssuePoll = { viewerId: string; version: string; issue: IssueView; unchanged?: never } | { viewerId: string; version: string; unchanged: true; issue?: never }

export function readIssue(id: string): Promise<IssueView & { botIds: string[] }>
export function readIssue(id: string, poll: { known?: string }): Promise<IssuePoll>
export async function readIssue(id: string, poll?: { known?: string }): Promise<IssueView | IssuePoll> {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  if (!issue.issuedIdentifier) await taskIdentifiers([{ id: issue.id, ownerId: issue.userId, scope: issue.scope }])
  return withIssueReadTransaction(async tx => {
    const documentScope = and(eq(issueDocuments.issueId, issues.id), eq(issueDocuments.userId, issues.userId))
    const stateDigest = sql<string | null>`md5(${issueDocuments.state})`
    const [locked] = await tx.select({
      ...issueSummaryColumns,
      content: poll ? issueAttrsContent : issues.content,
      ...(!poll && { botIds: sql<string[]>`array(${taskFactories(user.id)})` }),
      ...(poll && { bodyVersion: sql<string>`md5(${issues.content}::text)` }),
      ...(poll?.known && { documentVersion: sql<string | null>`(select ${stateDigest} from ${issueDocuments} where ${documentScope})` }),
    }).from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    const { canSteer } = await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id, 'detail')
    // Same unavailable task as the entry ACL, when deletion committed before
    // this lock. A cursor never turns a deleted task into an unchanged result.
    if (readIssueMetadata(locked.content).deletedAt) throw new ActionFailureError('issueNotFound')
    const { content, bodyVersion, documentVersion, ...columns } = locked
    const summary = await issueView({ ...columns, canSteer, content }, tx)
    if (!poll) return summary
    const versionFor = (digest: string | null | undefined) =>
      createHash('sha256').update(JSON.stringify([user.id, summary, bodyVersion, digest])).digest('hex').slice(0, 32)
    if (poll.known && poll.known === versionFor(documentVersion)) return { viewerId: user.id, version: poll.known, unchanged: true as const }
    // Factory can update its discussion under a shared issue lock. Version the exact state returned by this read.
    const [body] = await tx.select({ content: issues.content, state: issueDocuments.state, digest: stateDigest })
      .from(issues).leftJoin(issueDocuments, documentScope).where(eq(issues.id, id))
    let readOnlyDiscussions: ThreadRecord[] = []
    if (body.state) {
      const { loadIssueDocument, readIssueThreads } = await import('@/lib/task-comments/issue-document')
      const doc = loadIssueDocument(body.state, body.content)
      try { readOnlyDiscussions = readIssueThreads(doc) }
      finally { doc.destroy() }
    }
    return { viewerId: user.id, version: versionFor(body.digest), issue: { ...summary, content: body.content, readOnlyDiscussions } }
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
          return issue ? { issue: await issueView(issue, tx) } : { error: 'issueCreateFailed' }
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
    return { baseVersion, ...await taskActivityVersions(tx, id, issue.userId) }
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
    const { rows, hasMore, predecessor: predecessorRow } = await taskActivityVersions(tx, parsed.data.id, issue.userId, {
      revision: parsed.data.beforeRevision, id: parsed.data.beforeId,
    })
    const items = await enrichActivityActors(rows, issue.userId)
    const predecessor = predecessorRow ? (await enrichActivityActors([predecessorRow], issue.userId))[0] : null
    const last = items.at(-1)
    return { items, hasMore, predecessor, cursor: hasMore && last ? { revision: last.revision, id: last.id } : null }
  })
  return { viewerId: user.id, page }
}
