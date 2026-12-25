import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import type { JSONContent } from '@tiptap/react'
import { ActionFailureError } from '@/lib/action-error'
import { actingContext } from '@/lib/activity-actor'
import { db } from '@/lib/db'
import { queryVersion, queryVersionFromRowSignatures, queryVersions } from '@/lib/db/query-version'
import { issues, issueMembers, users } from '@/lib/db/schema'
import { teamIssues } from '@/lib/db/team-schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { checklistView, issueAttrsContent, issueChecklistChecked, issueChecklistTotal } from '@/lib/issue-summary-columns'
import { issueTeamScope } from '@/lib/issue-team-access'
import { issueVisibilityPredicate } from '@/lib/issue-visibility-policy'
import { changedListIds, listPositionKey, unchangedList, type ListPosition } from '@/lib/list-poll'
import { ownerListRead } from '@/lib/live/list-read-server'
import { beginOwnerListRead } from '@/lib/live/revision-read'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import { singleFlight } from '@/lib/single-flight'
import { dispatchedByBot } from '@/lib/task-dispatches'
import { taskAssignees, taskIdentifiers } from '@/lib/task-identifier-server'
import { taskListFilterPredicate } from '@/lib/task-list-filters'
import { TASK_LIST_PAGE_SIZE, type TaskListPageInput } from '@/lib/task-list-page'
import { accessibleTeamScopes } from '@/lib/team-access'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import { currentUser } from '@/lib/acting-user'

type TaskProjectView = {
  projectId: string | null
  environmentId?: string | null
  project: ReturnType<typeof readIssueMetadata>['project']
}

export type IssueSnapshotProjectDeps = {
  flightScope: string
  projectsQuery: (workspaceId: string) => Parameters<typeof queryVersions>[0][string]
  findAccessibleProject: (userId: string, workspaceId: string, projectId: string) => Promise<{ issueIds: string[] } | undefined>
  loadTaskProjects: (rows: ReadonlyArray<{ id: string; workspaceId: string }>) => Promise<Map<string, TaskProjectView>>
}

/**
 * A list row's state: null while the task is in its category's default, which the client resolves itself
 * (lib/issue-states.ts taskIssueState). Keeps the list's egress budget (tests/issue-list-egress.db.test.ts).
 */
const listStateId = sql<string | null>`case when exists (select 1 from workspace_issue_states s where s.id = ${issues.stateId} and s.is_default) then null else ${issues.stateId} end`
const notDeleted = sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')->>'deletedAt' is null`

async function getUserId() {
  const user = await currentUser()
  if (!user) throw new ActionFailureError('authRequired')
  return user.id
}

async function resolveFilterPredicates(args: {
  userId: string
  workspaceId: string
  teams: ReadonlyArray<{ id: string }>
  visibility: { predicate: SQL; links: Awaited<ReturnType<typeof issueTeamScope>> }
  filters: Omit<TaskListPageInput, 'workspaceId' | 'after'>
  after?: TaskListPageInput['after']
  findAccessibleProject: IssueSnapshotProjectDeps['findAccessibleProject']
}) {
  const { userId, workspaceId, teams, visibility, filters, after, findAccessibleProject } = args
  const { dispatchedBy, projectId, teamId, parentId, ...listFilters } = filters
  // Membership survives a later Run by a different Bot. Ask only about
  // the reader's own authorized dispatch history in this exact workspace.
  const dispatched = dispatchedBy ? dispatchedByBot(userId, workspaceId, dispatchedBy) : undefined
  const project = projectId ? await findAccessibleProject(userId, workspaceId, projectId) : undefined
  if (projectId && !project) throw new ActionFailureError('projectNotFound')
  const inProject = project ? sql`${issues.id} = any(${sql.param(project.issueIds)}::uuid[])` : undefined
  // Team scope is applied before LIMIT and checked again for the cursor anchor.
  // A client-side filter over the global first 100 rows misses older Team Tasks.
  if (teamId && !teams.some(team => team.id === teamId)) throw new ActionFailureError('teamNotFound')
  const teamIssueIds = teamId ? visibility.links.filter(link => link.teamId === teamId && link.workspaceId === workspaceId).map(link => link.issueId) : null
  const inTeam = teamIssueIds ? inArray(issues.id, teamIssueIds) : undefined
  // A relation belongs to the originator's tree. A retained parent UUID does
  // not grant access after the parent is deleted, moved or made private.
  const readParent = parentId ? db.select({ owner: issues.userId }).from(issues)
    .where(and(visibility.predicate, eq(issues.id, parentId))).limit(1) : undefined
  if (readParent && !(await readParent).length) throw new ActionFailureError('issueNotFound')
  const inParent = parentId && readParent ? and(
    sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')->>'parentId' = ${parentId}`,
    sql`${issues.userId} = (${readParent})`,
  ) : undefined
  // The list filters and views (Capy's task list) narrow before LIMIT, like the Team scope above.
  const filtered = taskListFilterPredicate(listFilters, userId)
  let continuation
  if (after) {
    // JavaScript timestamps carry milliseconds; PostgreSQL orders the exact
    // microsecond and UUID. Re-read the visible anchor before continuing.
    const [anchor] = await db.select({ time: sql<string>`${issues.updatedAt}::text` }).from(issues)
      .leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
      .where(and(visibility.predicate, dispatched, inProject, inTeam, inParent, filtered, eq(issues.id, after.id), eq(issues.workspaceId, workspaceId), notDeleted)).limit(1)
    if (!anchor || new Date(anchor.time).getTime() !== Date.parse(after.updatedAt)) throw new ActionFailureError('issueStale')
    continuation = sql`(${issues.updatedAt}, ${issues.id}) < (${anchor.time}::timestamptz, ${after.id}::uuid)`
  }
  return { teamId, listFilters, whereClause: and(visibility.predicate, dispatched, inProject, inTeam, inParent, filtered, continuation, notDeleted) }
}

function buildCandidateSelect(userId: string) {
  return {
    id: issues.id, ownerId: issues.userId, issuedIdentifier: issues.issuedIdentifier, ownerName: users.name, ownerImage: users.image,
    // The list decodes only attrs. Its metadata projection can omit the document type.
    title: issues.title, content: sql<JSONContent>`${issueAttrsContent} - 'type'`.as('content'), checklistTotal: issueChecklistTotal.as('checklistTotal'),
    checklistChecked: issueChecklistChecked.as('checklistChecked'), status: issues.status, stateId: listStateId.as('stateId'),
    canSteer: resourceAccessPredicate(userId, issues.workspaceId, 'task', issues.id, 'canSteer').as('canSteer'),
    canDelete: sql<boolean>`(${issues.userId} = ${userId} and ${resourceAccessPredicate(userId, issues.workspaceId, 'task', issues.id, 'canManageAccess')})`.as('canDelete'),
    priority: issues.priority, scope: issues.scope, revision: issues.revision, createdAt: issues.createdAt, updatedAt: issues.updatedAt,
  }
}

export async function readIssueSnapshotImpl(
  deps: IssueSnapshotProjectDeps,
  workspaceId?: string,
  known?: string,
  previous?: ListPosition[],
  after?: TaskListPageInput['after'],
  filters: Omit<TaskListPageInput, 'workspaceId' | 'after'> = {},
) {
  const userId = await getUserId()
  const context = await loadWorkspaceContext(workspaceId)
  // Before the list: the selected workspace's key and the home's key, both of which this list listens to.
  const begun = await beginOwnerListRead(userId, ['issue_list'], [{ kind: 'issue_list', id: context.workspace.id }])
  const live = { ...await ownerListRead(userId, [], Date.now(), begun), selectedWorkspaceId: context.workspace.id }
  // Membership is fresh for each poll. Reuse only this operation's narrow
  // identity rows for visibility, workspace filtering and remaining links.
  const allTeams = await accessibleTeamScopes(userId)
  const teams = allTeams.filter(team => team.workspaceId === context.workspace.id)
  const linksQuery = workspaceDb.select({ issueId: teamIssues.issueId, teamId: teamIssues.teamId, workspaceId: teamIssues.workspaceId }).from(teamIssues)
    .where(and(eq(teamIssues.workspaceId, context.workspace.id), or(eq(teamIssues.userId, userId), teams.length ? inArray(teamIssues.teamId, teams.map(team => team.id)) : undefined)))
  const membersQuery = workspaceDb.select({ userId: workspaceMembers.userId, status: workspaceMembers.status }).from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, context.workspace.id))
  const { linksVersion, membersVersion, projectsVersion } = await queryVersions(
    { linksVersion: linksQuery, membersVersion: membersQuery, projectsVersion: deps.projectsQuery(context.workspace.id) },
    workspaceDb,
  )
  const visibility = {
    predicate: issueVisibilityPredicate(userId, { allowedIds: [], workspaceIds: [context.workspace.id] }),
    links: await issueTeamScope(userId, [], { teams, withTaskNumbers: true }),
  }
  const { teamId, listFilters, whereClause } = await resolveFilterPredicates({
    userId, workspaceId: context.workspace.id, teams, visibility, filters, after, findAccessibleProject: deps.findAccessibleProject,
  })
  const candidateSelect = buildCandidateSelect(userId)
  const candidates = db.select(candidateSelect).from(issues).leftJoin(users, eq(users.id, issues.userId)).leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
    .where(whereClause).orderBy(desc(issues.updatedAt), desc(issues.id)).limit(TASK_LIST_PAGE_SIZE).as('task_list')
  const assigneeIdentifiers = sql`jsonb_build_array(
    (select jsonb_build_array(person.name,person.image) from "user" person where person.id = coalesce(task_list.content->'attrs'->'mikka',task_list.content->'attrs'->'orvilo')->'assignee'->>'id')
  )`.as('identifiers')
  const signature = db.select({ id: candidates.id, scope: candidates.scope, updatedAt: candidates.updatedAt, item: sql`to_jsonb(task_list)`.as('item'), identifiers: assigneeIdentifiers }).from(candidates)
  const buildVersion = (tasksVersion: string) =>
    createHash('sha256').update(JSON.stringify([userId, context.workspace.id, teamId ?? null, listFilters, teams.map(team => team.id).sort(), tasksVersion, linksVersion, membersVersion, projectsVersion])).digest('hex').slice(0, 32)
  if (known !== undefined) {
    // Warm poll: check the 32-byte Postgres hash first so unchanged polls never transfer rows.
    const knownVersion = buildVersion(await queryVersion(signature))
    if (known === knownVersion) return { ...unchangedList(knownVersion), live }
  }
  const signed = signature.as('task_signatures')
  const manifest = await db.select({ id: signed.id, scope: signed.scope, signature: sql<string>`md5(to_jsonb(task_signatures)::text)` })
    .from(signed).orderBy(desc(signed.updatedAt), desc(signed.id))
  const version = buildVersion(queryVersionFromRowSignatures(manifest.map(row => row.signature)))
  if (known === version) return { ...unchangedList(version), live }
  const knownLinks = new Map(visibility.links.map(link => [link.issueId, link]))
  const missingIds = manifest.filter(row => !knownLinks.has(row.id)).map(row => row.id)
  const missingTaskNumbers = manifest.some(row => row.scope === 'workspace' && !knownLinks.has(row.id))
  const links = [
    ...manifest.flatMap(row => { const link = knownLinks.get(row.id); return link ? [link] : [] }),
    ...await issueTeamScope(userId, missingIds, { onlyIssueIds: missingIds, teams: allTeams, withTaskNumbers: missingTaskNumbers }),
  ]
  const taskTeams = new Map(links.flatMap(link => typeof link.key === 'string' && typeof link.number === 'number'
    ? [[link.issueId, { key: link.key, number: link.number }] as const] : []))
  const positions = manifest.map(row => ({
    id: row.id,
    version: createHash('sha256').update(JSON.stringify([userId, context.workspace.id, row.signature, membersVersion, projectsVersion, links.find(link => link.issueId === row.id)?.teamId ?? null])).digest('hex').slice(0, 32),
  }))
  return singleFlight([deps.flightScope, userId, context.workspace.id, context.role,
    actingContext.getStore()?.tokenWorkspaceId ?? null, allTeams.map(team => `${team.id}:${team.workspaceId}`).sort().join(','),
    teamId ?? null, version, known ?? null, listPositionKey(previous), JSON.stringify(positions)], async () => {
    const changedIds = changedListIds(positions, previous)
    const payloadTaskList = changedIds.length
      ? db.select(candidateSelect).from(issues).leftJoin(users, eq(users.id, issues.userId))
          .leftJoin(issueMembers, and(eq(issueMembers.issueId, issues.id), eq(issueMembers.memberId, userId)))
          .where(and(inArray(issues.id, changedIds), visibility.predicate, notDeleted))
          .as('task_list')
      : null
    const rows = payloadTaskList
      ? await db.select().from(payloadTaskList).where(inArray(payloadTaskList.id, changedIds))
          .orderBy(desc(payloadTaskList.updatedAt), desc(payloadTaskList.id))
      : []
    const liveRows = rows.filter(row => !readIssueMetadata(row.content).deletedAt).map(row => ({ ...row, workspaceId: context.workspace.id }))
    const identifiers = new Map(liveRows.filter(row => row.issuedIdentifier).map(row => [row.id, row.issuedIdentifier]))
    const unissued = liveRows.filter(row => !row.issuedIdentifier)
    for (const [id, identifier] of await taskIdentifiers(unissued.map(row => ({ id: row.id, ownerId: row.ownerId, scope: row.scope, number: readIssueMetadata(row.content).number })), db, taskTeams)) identifiers.set(id, identifier)
    const assignees = await taskAssignees(liveRows.map(row => ({ id: row.id, workspaceId: row.workspaceId, assignee: readIssueMetadata(row.content).assignee })))
    const taskProjects = await deps.loadTaskProjects(liveRows)
    return { version, live, positions, ...(previous ? { delta: true as const } : {}), items: liveRows.map(({ content, checklistTotal, checklistChecked, ...issue }) => ({
      ...issue, issuedIdentifier: identifiers.get(issue.id) ?? null, identifier: identifiers.get(issue.id) ?? null,
      projectId: taskProjects.get(issue.id)?.projectId ?? null, teamId: links.find(link => link.issueId === issue.id)?.teamId ?? null,
      ...(taskProjects.get(issue.id)?.environmentId ? { environmentId: taskProjects.get(issue.id)!.environmentId! } : {}),
      metadata: { ...readIssueMetadata(content), assignee: assignees.get(issue.id) ?? null, project: taskProjects.get(issue.id)?.project ?? null } as ReturnType<typeof readIssueMetadata>,
      checklist: checklistView(checklistTotal, checklistChecked),
    })) }
  })
}
