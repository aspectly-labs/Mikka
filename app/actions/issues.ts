'use server'

import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { JSONContent } from '@tiptap/react'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { currentUser } from '@/lib/acting-user'
import { actingContext } from '@/lib/activity-actor'
import { enrichActivityActors } from '@/lib/activity-actor-server'
import { cacheReadAction } from '@/lib/cache-read-action'
import { db } from '@/lib/db'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { projectDb, projects, projectTasks } from '@/lib/db/projects'
import { issues, issueVersions } from '@/lib/db/schema'
import { requireIssueAccess, requireIssueAccessWithoutBody, requireUser } from '@/lib/issue-access'
import { blockFlagSchema } from '@/lib/issue-metadata'
import { requireCurrentIssueWorkspace, requireLockedIssueScope, withIssueReadTransaction } from '@/lib/issue-scope-authorization'
import { changeIssueScopeLocally, previewPersonalScope } from '@/lib/issue-scope-store'
import { readIssueState } from '@/lib/issue-states-store'
import { issueVisibilityPredicate } from '@/lib/issue-visibility-policy'
import { readListPositions, type ListPosition } from '@/lib/list-poll'
import { accessibleProjects, projectViewsForTasks } from '@/lib/project-access'
import { effectiveRequestWorkspace } from '@/lib/request-workspace'
import type { BlockFlag } from '@/lib/task-blocked'
import type { CreateOnlyCommand, DispatchReceiptInput } from '@/lib/task-create-command'
import { createUnstartedTask } from '@/lib/task-create-only'
import { readTaskDispatchReceipt } from '@/lib/task-dispatch-receipt'
import { TASK_SCOPES } from '@/lib/task-identifier'
import { nextTaskListCursor, taskListPageInput, type TaskListPageInput } from '@/lib/task-list-page'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { createTeamIssueForUser } from '@/lib/team-issue-create'
import { promoteExistingIssueForUser } from '@/lib/team-issue-promotion'
import { readIssueSnapshotImpl, type IssueSnapshotProjectDeps } from './_internal/task-snapshot'
import {
  issueInputSchema, persistIssue, pollIssueDetail, readEarlierIssueActivity,
  readIssue, readIssueActivityPage, readIssueVersionSummaries,
  type IssueView, type SaveIssueInput,
} from './_internal/task-mutations'

export type { IssueView }

async function getUserId() {
  const user = await currentUser()
  if (!user) throw new ActionFailureError('authRequired')
  return user.id
}

const snapshotProjectDeps: IssueSnapshotProjectDeps = {
  flightScope: '/actions/issues/poll',
  projectsQuery: workspaceId => projectDb.select({ issueId: projectTasks.issueId, projectId: projects.id, name: projects.name }).from(projectTasks)
    .innerJoin(projects, and(eq(projects.id, projectTasks.projectId), eq(projects.workspaceId, projectTasks.workspaceId)))
    .where(eq(projectTasks.workspaceId, workspaceId)),
  findAccessibleProject: async (userId, workspaceId, projectId) => (await accessibleProjects(userId, projectDb, workspaceId, projectId))[0],
  loadTaskProjects: rows => projectViewsForTasks(rows),
}

// SWR passes its cache key as an argument. Keep this public fetcher zero-argument.
export async function listIssues() {
  return (await readIssues()).items!
}

/** Auth and visibility are checked on every poll, including unchanged results. */
export async function pollIssues(known?: string, positions?: readonly ListPosition[]) {
  const previous = readListPositions(positions, 100)
  const valid = positions === undefined || previous !== undefined
  return readIssues(undefined, valid && known && /^[0-9a-f]{32}$/.test(known) ? known : undefined, previous)
}

/** The browser receives access failures as explicit codes, not a redacted
 * Server Action exception, so persisted data is cleared on its next sync. */
export async function syncIssueList(known?: string, positions?: readonly ListPosition[]) {
  return cacheReadAction(async () => ({ snapshot: await pollIssues(known, positions) }))
}

/** Explicit API workspace selection, with the same acting-user/membership checks. */
export async function listWorkspaceIssues(workspaceId: string) {
  z.uuid().parse(workspaceId)
  return (await readIssues(workspaceId)).items!
}

/** Count the current reader's human assignments across the full authorized collection. */
export async function countAssignedWorkspaceTasks(workspaceId: string) {
  z.uuid().parse(workspaceId)
  const user = await requireUser()
  return withTaskWorkspace(user, workspaceId, async () => {
    const assignee = sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')->'assignee'`
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(issues).where(and(
      issueVisibilityPredicate(user.id, [workspaceId]),
      sql`${assignee}->>'kind' = 'member' and ${assignee}->>'id' = ${user.id}`,
    ))
    return { count: row.count }
  })
}

async function readIssues(workspaceId?: string, known?: string, previous?: ListPosition[]) {
  return withDatabaseOperation('/actions/issues/poll', () => readIssueSnapshotImpl(snapshotProjectDeps, workspaceId, known, previous))
}

export async function listWorkspaceTaskPage(input: TaskListPageInput) {
  const { workspaceId, after, ...filters } = taskListPageInput.parse(input)
  if (await effectiveRequestWorkspace(await requireUser()) !== workspaceId) throw new ActionFailureError('workspaceAccessDenied')
  try {
    const snapshot = await withDatabaseOperation('/actions/issues/page', () => readIssueSnapshotImpl(snapshotProjectDeps, workspaceId, undefined, undefined, after, filters))
    const items = snapshot.items ?? []
    const { revisions } = snapshot.live
    return { workspaceId, items, next: nextTaskListCursor(items), reset: false, ...(revisions && { live: { revisions } }) }
  } catch (error) {
    if (error instanceof ActionFailureError && error.code === 'issueStale') return { workspaceId, items: [], next: null, reset: true }
    throw error
  }
}

/** A missing, deleted or inaccessible task is an expected answer, not a server error. */
export async function getIssue(id: string): Promise<ActionResult<{ issue: IssueView }>> {
  return runAction(async () => ({ issue: await readIssue(id) }))
}

/** A cached detail still checks its current ACL. Its body hash is computed in
 * Postgres so a warm read returns no document unless the visible view changed. */
export async function pollIssue(id: string, known?: string): Promise<ActionResult<{ viewerId: string; version: string; issue: IssueView; unchanged?: never } | { viewerId: string; version: string; unchanged: true; issue?: never }>> {
  return cacheReadAction(() => withDatabaseOperation('/actions/issues/detail', () => pollIssueDetail(id, known)))
}

export async function saveIssue(input: SaveIssueInput) {
  return persistIssue(input)
}

/** Explicit local team choice. Use a stable requestId on retries. No Linear
 * destination is inferred; the returned task is blocked from provider sync. */
export async function createIssueForTeam(input: { requestId: string; teamId: string; title: string; content: JSONContent; status: string; priority: string }) {
  return runAction(async () => {
    // An actAs context can represent an agent or a trusted internal caller;
    // neither is evidence of a signed-in human choosing this team.
    if (actingContext.getStore()) return { error: 'teamIssueAccessDenied' as const }
    const userId = await getUserId()
    return createTeamIssueForUser(userId, input)
  })
}

export async function createTaskOnly(input: CreateOnlyCommand) {
  return runAction(() => createUnstartedTask(input))
}

export async function getDispatchedTaskReceipt(input: DispatchReceiptInput) {
  return readTaskDispatchReceipt(input)
}

/** Attach an existing task to a team in the task's immutable workspace. */
export async function promoteIssueToTeam(input: { requestId: string; issueId: string; revision: number; teamId: string; expectedTeamId: string | null }) {
  return runAction(async () => {
    if (actingContext.getStore()) return { error: 'teamIssueAccessDenied' as const }
    return promoteExistingIssueForUser(await getUserId(), input)
  })
}

/**
 * Moves a task to a status. `stateId` picks one of the workspace's states (lib/issue-states.ts); its category must
 * equal `status`. Without it the task takes the category's default state, unless it is already in that category.
 */
export async function moveIssue(input: { id: string; status: string; stateId?: string; revision: number; block?: BlockFlag }): Promise<ActionResult<{ issue: IssueView }>> {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), status: issueInputSchema.shape.status, stateId: z.uuid().optional(), revision: z.number().int().positive(), block: blockFlagSchema.optional() }).safeParse(input)
    if (!parsed.success) return { error: 'issueMoveInvalid' }
    const issue = await readIssue(parsed.data.id)
    if (issue.revision !== parsed.data.revision) return { error: 'issueStale' }
    const state = parsed.data.stateId && issue.workspaceId ? await readIssueState(db, issue.workspaceId, parsed.data.stateId) : null
    if (parsed.data.stateId && (!state || state.category !== parsed.data.status)) return { error: 'issueStateNotFound' }
    if (issue.status === parsed.data.status && (!state || state.id === issue.stateId) && !parsed.data.block) return { issue }
    return persistIssue({ ...issue, workspaceId: issue.workspaceId ?? undefined, status: parsed.data.status, stateId: undefined }, parsed.data.block, state ?? undefined)
  })
}

export async function changeIssuePriority(input: { id: string; priority: string; revision: number }): Promise<ActionResult<{ issue: IssueView }>> {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), priority: issueInputSchema.shape.priority, revision: z.number().int().positive() }).safeParse(input)
    if (!parsed.success) return { error: 'issuePriorityInvalid' }
    const issue = await readIssue(parsed.data.id)
    if (issue.revision !== parsed.data.revision) return { error: 'issueStale' }
    if (issue.priority === parsed.data.priority) return { issue }
    return saveIssue({ ...issue, workspaceId: issue.workspaceId ?? undefined, priority: parsed.data.priority, stateId: undefined })
  })
}

/** Preview is owner-only and does not make a provider request. A positive
 * externalCopyPossible means an old remote copy may still be team-visible. */
export async function previewIssuePersonalScope(id: string) {
  return runAction(async () => {
    const userId = await getUserId()
    if (!z.uuid().safeParse(id).success) return { error: 'issueScopeInvalid' as const }
    await requireIssueAccess(id)
    return previewPersonalScope(userId, id)
  })
}

/** The owner's confirmation retires the local link. */
export async function confirmIssuePersonalScope(input: { id: string; revision: number; confirmation: string }) {
  return runAction(async () => {
    const userId = await getUserId()
    const parsed = z.object({ id: z.uuid(), revision: z.number().int().positive(), confirmation: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(input)
    if (!parsed.success) return { error: 'issueScopeInvalid' as const }
    await requireIssueAccess(parsed.data.id)
    return changeIssueScopeLocally(userId, { id: parsed.data.id, revision: parsed.data.revision, scope: 'personal' }, { allowLinkedPersonal: true, confirmation: parsed.data.confirmation })
  })
}

export async function listIssueVersions(id: string) {
  const { issue, user } = await requireIssueAccessWithoutBody(id)
  const userId = issue.userId
  const versions = await withIssueReadTransaction(async tx => {
    const [locked] = await tx.select({ userId: issues.userId, scope: issues.scope, workspaceId: issues.workspaceId, scopeVersion: issues.scopeVersion }).from(issues).where(eq(issues.id, id)).for('share')
    requireLockedIssueScope(locked, user.id, issue.scopeVersion, issue.workspaceId)
    await requireCurrentIssueWorkspace(user, issue.workspaceId, issue.id)
    return tx.select().from(issueVersions).where(and(eq(issueVersions.issueId, id), eq(issueVersions.userId, userId))).orderBy(desc(issueVersions.revision)).limit(50)
  })
  return enrichActivityActors(versions, userId)
}

/** Activity reads metadata only. Complete historical bodies are loaded by
 * listIssueVersions when the person opens the description-history dialog. */
export async function pollIssueVersionSummaries(id: string, known?: string, previous?: readonly ListPosition[]) {
  return cacheReadAction(() => withDatabaseOperation('/actions/issues/activity', () => readIssueVersionSummaries(id, known, previous)))
}

/** Activity reads a bounded metadata page. Complete historical bodies are loaded separately. */
export async function pollIssueActivityPage(id: string, known?: string) {
  return cacheReadAction(() => withDatabaseOperation('/actions/issues/activity', () => readIssueActivityPage(id, known)))
}

/** Fetch the next older keyset page. Auth, current task scope and deletion state
 * are rechecked on every request; the cursor only bounds ordering, never access. */
export async function loadEarlierIssueActivity(id: string, beforeRevision: number, beforeId: string) {
  return cacheReadAction(() => withDatabaseOperation('/actions/issues/activity-earlier', () => readEarlierIssueActivity(id, beforeRevision, beforeId)))
}

/**
 * The one-click scope change (MIK-47). The person's choice wins over the
 * agent's and becomes an example for its next judgment. Linked transitions
 * retain historical provider associations through local detachment records.
 */
export async function setIssueScope(input: { id: string; revision: number; scope: string }): Promise<ActionResult<{ issue: IssueView }>> {
  return runAction(async () => {
    const parsed = z.object({ id: z.uuid(), revision: z.number().int().positive(), scope: z.enum(TASK_SCOPES) }).safeParse(input)
    if (!parsed.success) return { error: 'issueScopeInvalid' }
    const userId = await getUserId()
    const { issue } = await requireIssueAccess(parsed.data.id)
    if (issue.userId !== userId) return { error: 'issueScopeOwnerOnly' }
    // This legacy action has no team target or team permission check. It must
    // not infer the owner's active Linear team or publish an unassigned task.
    if (parsed.data.scope === 'workspace') return { error: 'issueScopeTeamRequired' }
    return changeIssueScopeLocally(userId, parsed.data, { allowLinkedPersonal: true })
  })
}
