import 'server-only'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { drizzle } from 'drizzle-orm/node-postgres'
import * as appSchema from '@/lib/db/schema'
import { agentRuns, artifacts, bots, conversations, issues, teamIssueCreateRequests, teamIssuePromotions, workspaceBilling, workspaceCreditGrants, workspaceSettings } from '@/lib/db/schema'
import { projectEvents, projects } from '@/lib/db/project-schema'
import { teamIssueCreateReceipts, teamIssuePromotionReceipts, teamIssues, teamMembers, teamProjects, teams } from '@/lib/db/team-schema'
import { workspaceInvitations, workspaceMembers, workspaceSlugRedirects, workspaces } from '@/lib/db/workspace-schema'
import { workspaceDb, workspacePool } from '@/lib/workspace-db'
import { requireWorkspace, WorkspaceError, type WorkspaceTransaction } from '@/lib/workspace-access'
import { enqueueWorkspaceAudit, type AuditRequestContext } from '@/lib/audit/delivery'
import { deleteWorkspaceRows, workspaceDeletionStatements } from '@/lib/workspace-rows'
import { teardownWorkspaceMachines, teardownWorkspaceMachinesWithClient } from '@/lib/cloud-computer/workspace-teardown'
import { parseWorkspaceIcon } from './icon'
import { syncWorkspaceTaskPrefix } from '@/lib/task-identifier-server'
import { updateWorkspaceInput, type UpdateWorkspaceInput } from './general-input'
import { isReservedWorkspaceSlug } from '@/lib/workspace-slug'
import { ownerListChanged, workspaceListChanged, workspaceListScopesBeforeChange, workspaceListScopeChanged } from '../live/lists'
import { markReviewSessionsRevoked, drainRevokedReviewSessions } from '../coding-workspace/review-sessions'
import { armDueTimerSoon } from '@/lib/due-timer'
import { directPoolOptions } from '../../scripts/postgres-connection.mjs'
import { serverFlagEnabled } from '@/lib/posthog-server'

export type MainTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export interface WorkspaceGeneral {
  id: string
  name: string
  slug: string | null
  icon: string | null
  taskPrefix: string | null
}

function profile(workspace: typeof workspaces.$inferSelect): WorkspaceGeneral {
  return {
    id: workspace.id, name: workspace.name, slug: workspace.slug, icon: workspace.icon, taskPrefix: workspace.taskPrefix,
  }
}

/** Subscription states that still bill the customer. */
export const BILLING_LIVE_STATUSES = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'] as const

/** Another workspace already uses or used this slug (old slugs keep redirecting), or it is a reserved system route. */
async function slugBelongsElsewhere(tx: WorkspaceTransaction, slug: string, workspaceId: string) {
  if (isReservedWorkspaceSlug(slug)) return true
  const [current] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.slug, slug), ne(workspaces.id, workspaceId))).limit(1)
  if (current) return true
  const [redirect] = await tx.select({ id: workspaceSlugRedirects.workspaceId }).from(workspaceSlugRedirects).where(eq(workspaceSlugRedirects.slug, slug)).limit(1)
  return Boolean(redirect && redirect.id !== workspaceId)
}

/** Slugs reserved by system routes or a redirect cannot be taken by a new workspace either. */
export async function slugIsReserved(tx: WorkspaceTransaction, slug: string) {
  if (isReservedWorkspaceSlug(slug)) return true
  const [redirect] = await tx.select({ id: workspaceSlugRedirects.workspaceId }).from(workspaceSlugRedirects).where(eq(workspaceSlugRedirects.slug, slug)).limit(1)
  return Boolean(redirect)
}

/** 常规: rename, change the URL slug (old slug redirects) and set or clear the icon. Admins only. */
export async function updateWorkspaceGeneral(actorId: string, workspaceId: string, input: UpdateWorkspaceInput, audit?: AuditRequestContext): Promise<WorkspaceGeneral> {
  const values = updateWorkspaceInput.parse(input)
  const icon = values.icon === undefined ? undefined : parseWorkspaceIcon(values.icon)
  if (icon === false) throw new WorkspaceError('workspaceIconInvalid')
  const saved = await workspaceDb.transaction(async tx => {
    const { workspace, membership } = await requireWorkspace(tx, workspaceId, actorId, true)
    // A task prefix and a Team key spell the same `KEY-N` namespace: once both
    // exist their future numbers collide, so reserve the prefix here and the
    // Team key side in saveTeam.
    if (values.taskPrefix && values.taskPrefix !== workspace.taskPrefix) {
      const [clash] = await tx.select({ id: teams.id }).from(teams)
        .where(and(eq(teams.workspaceId, workspaceId), eq(teams.identifier, values.taskPrefix))).limit(1)
      if (clash) throw new WorkspaceError('workspaceTaskPrefixClashesWithTeam')
    }
    const changes: Partial<typeof workspaces.$inferInsert> = {}
    if (values.name !== undefined && values.name !== workspace.name) changes.name = values.name
    if (icon !== undefined && icon !== workspace.icon) changes.icon = icon
    if (values.taskPrefix !== undefined && values.taskPrefix !== workspace.taskPrefix) changes.taskPrefix = values.taskPrefix
    if (values.slug !== undefined && values.slug !== workspace.slug) {
      // Serialize namespace changes across Workspaces before checking redirects.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('mikka-workspace-slugs', 0))`)
      if (await slugBelongsElsewhere(tx, values.slug, workspaceId)) throw new WorkspaceError('workspaceSlugTaken')
      // Taking back one of this workspace's own old slugs removes its redirect.
      await tx.delete(workspaceSlugRedirects).where(and(eq(workspaceSlugRedirects.slug, values.slug), eq(workspaceSlugRedirects.workspaceId, workspaceId)))
      if (workspace.slug) await tx.insert(workspaceSlugRedirects).values({ slug: workspace.slug, workspaceId }).onConflictDoNothing()
      changes.slug = values.slug
    }
    if (!Object.keys(changes).length) return profile(workspace)
    const [updated] = await tx.update(workspaces).set(changes).where(eq(workspaces.id, workspaceId)).returning()
    await workspaceListScopeChanged(tx, workspaceId, [])
    if (changes.slug && changes.slug !== workspace.slug && workspace.slug) await enqueueWorkspaceAudit(tx, {
      workspaceId, actor: { type: 'user', id: actorId, name: membership.name }, action: 'workspace.slug_changed',
      target: { type: 'workspace', id: workspaceId, label: updated.name }, metadata: { from: workspace.slug, to: changes.slug }, ...audit,
    })
    return profile(updated)
  })
  // The allocator reads the mirror in the application database; sync after the
  // workspace commit even when the value did not change, so a missing or stale
  // mirror converges on the next save instead of silently keeping W<uuid>.
  if (values.taskPrefix !== undefined) await syncWorkspaceTaskPrefix(workspaceId)
  return saved
}

/**
 * Who may 转让工作区: the owner (`mikka_workspaces.userId`) while an admin, or any
 * admin once the owner is no longer an active admin here (left, suspended or demoted),
 * so a workspace never ends up with nobody able to hand it on.
 */
async function mayTransfer(tx: WorkspaceTransaction, workspace: typeof workspaces.$inferSelect, role: 'admin' | 'member', actorId: string) {
  // A personal workspace is its owner's and has no one to hand it to (decision 2026-11-02-0203).
  if (role !== 'admin' || workspace.kind === 'personal') return false
  if (workspace.userId === actorId) return true
  const [owner] = await tx.select({ userId: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, workspace.userId), eq(workspaceMembers.role, 'admin'), eq(workspaceMembers.status, 'active'))).limit(1)
  return !owner
}

/** 常规 as the viewer sees it. Any active member may read; `canEdit` is true for admins only, `canTransfer` per mayTransfer; `personal` cannot be deleted. */
export async function readWorkspaceGeneral(actorId: string, workspaceId: string): Promise<WorkspaceGeneral & { canEdit: boolean; canTransfer: boolean; personal: boolean }> {
  return workspaceDb.transaction(async tx => {
    const { workspace, membership } = await requireWorkspace(tx, workspaceId, actorId)
    const canTransfer = await mayTransfer(tx, workspace, membership.role, actorId)
    return { ...profile(workspace), canEdit: membership.role === 'admin', canTransfer, personal: workspace.kind === 'personal' }
  })
}

export interface WorkspaceTransferTarget { userId: string; name: string; email: string }

/** 转让工作区: the active members other than the caller, who could become the owner. */
export async function workspaceTransferTargets(actorId: string, workspaceId: string): Promise<WorkspaceTransferTarget[]> {
  return workspaceDb.transaction(async tx => {
    const { workspace, membership } = await requireWorkspace(tx, workspaceId, actorId, true)
    if (!await mayTransfer(tx, workspace, membership.role, actorId)) throw new WorkspaceError('workspaceAccessDenied')
    return tx.select({ userId: workspaceMembers.userId, name: workspaceMembers.name, email: workspaceMembers.email }).from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.status, 'active'), ne(workspaceMembers.userId, actorId)))
      .orderBy(asc(workspaceMembers.createdAt))
  })
}

export interface WorkspaceTransfer { owner: WorkspaceTransferTarget; previousRole: 'admin' | 'member' }

/**
 * 转让工作区: makes another active member the owner; a member is promoted to admin.
 * The previous owner stays an admin (they can step down in 成员).
 */
export async function transferWorkspaceOwnership(actorId: string, workspaceId: string, toUserId: string, audit?: AuditRequestContext): Promise<WorkspaceTransfer> {
  z.uuid().parse(workspaceId)
  const to = z.string().min(1).max(200).parse(toUserId)
  return workspaceDb.transaction(async tx => {
    // requireWorkspace locks the workspace row, so two transfers run one after the other.
    const { workspace, membership } = await requireWorkspace(tx, workspaceId, actorId, true)
    if (!await mayTransfer(tx, workspace, membership.role, actorId)) throw new WorkspaceError('workspaceAccessDenied')
    if (to === actorId) throw new WorkspaceError('workspaceTransferTargetInvalid')
    const [target] = await tx.select().from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, to), eq(workspaceMembers.status, 'active'))).for('update').limit(1)
    if (!target) throw new WorkspaceError('workspaceTransferTargetInvalid')
    if (target.role !== 'admin') await tx.update(workspaceMembers).set({ role: 'admin' }).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, to)))
    await tx.update(workspaces).set({ userId: to }).where(eq(workspaces.id, workspaceId))
    await workspaceListChanged(tx, workspaceId, ['workspace_settings'])
    const base = { workspaceId, actor: { type: 'user' as const, id: actorId, name: membership.name }, target: { type: 'member', id: target.userId, label: target.name || target.email }, ...audit }
    if (target.role !== 'admin') await enqueueWorkspaceAudit(tx, { ...base, action: 'member.role_changed', metadata: { oldRole: target.role, newRole: 'admin' } })
    await enqueueWorkspaceAudit(tx, { ...base, action: 'workspace.ownership_transferred' })
    return { owner: { userId: target.userId, name: target.name, email: target.email }, previousRole: target.role }
  })
}

/** What 删除工作区 (S-I) lists before the name is typed. Admins only. */
export interface WorkspaceDeletionImpact { bots: number; tasks: number; teams: number; purchasedPoints: number }

export async function workspaceDeletionImpact(actorId: string, workspaceId: string): Promise<WorkspaceDeletionImpact> {
  return workspaceDb.transaction(async tx => {
    await requireWorkspace(tx, workspaceId, actorId, true)
    const [teamRow] = await tx.select({ n: sql<number>`count(*)::int` }).from(teams).where(eq(teams.workspaceId, workspaceId))
    const [taskRow] = await db.select({ n: sql<number>`count(*)::int` }).from(issues).where(eq(issues.workspaceId, workspaceId))
    const [botRow] = await db.select({ n: sql<number>`count(*)::int` }).from(bots).where(eq(bots.workspaceId, workspaceId))
    const [pointRow] = await db.select({ n: sql<number>`coalesce(sum(${workspaceCreditGrants.points}), 0)::int` }).from(workspaceCreditGrants)
      .where(and(eq(workspaceCreditGrants.workspaceId, workspaceId), eq(workspaceCreditGrants.bucket, 'purchased')))
    return { bots: botRow?.n ?? 0, tasks: taskRow?.n ?? 0, teams: teamRow?.n ?? 0, purchasedPoints: pointRow?.n ?? 0 }
  })
}

/** /w/<slug> fallback: the current slug of the workspace that used to have this one, for its active members. */
export async function resolveSlugRedirect(slug: string, userId: string): Promise<string | null> {
  const [row] = await workspaceDb.select({ slug: workspaces.slug }).from(workspaceSlugRedirects)
    .innerJoin(workspaces, eq(workspaces.id, workspaceSlugRedirects.workspaceId))
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active')))
    .where(eq(workspaceSlugRedirects.slug, slug)).limit(1)
  return row?.slug ?? null
}

export interface WorkspaceDeletion {
  deleted: { bots: number; threads: number; tasks: number; projects: number; teams: number; invitations: number; members: number }
  /** Where the deleting admin lands next; null when they have no other workspace (one is created on the next visit). */
  nextWorkspaceId: string | null
}

/** Raw SQL in a Drizzle transaction, for deleteWorkspaceRows. */
const rawQuery = (tx: MainTransaction) => ({
  query: async (text: string, values: unknown[] = []) => {
    const query = sql.join(text.split(/(\$\d+)/).map(part => /^\$\d+$/.test(part) ? sql`${sql.param(values[Number(part.slice(1)) - 1])}` : sql.raw(part)))
    // Drizzle wraps the driver's error; its Postgres code decides whether a delete waits for the next pass.
    try { return await tx.execute(query) } catch (error) { throw (error as { cause?: unknown }).cause ?? error }
  },
}) as unknown as Pick<PoolClient, 'query'>

/**
 * Everything in the app database that belongs to the workspace: the steps
 * below, then every other row keyed by it (deleteWorkspaceRows), its secrets
 * included. Personal data (accounts, personal tasks, personal model
 * subscriptions in byos_*, Linear and GitHub connections, which are per
 * person) is left alone.
 */
async function deleteAppData(tx: MainTransaction, workspaceId: string, teamIds: string[]) {
  const [billing] = await tx.select({ status: workspaceBilling.status }).from(workspaceBilling).where(eq(workspaceBilling.workspaceId, workspaceId)).for('update').limit(1)
  if (billing?.status && (BILLING_LIVE_STATUSES as readonly string[]).includes(billing.status)) throw new WorkspaceError('workspaceHasActiveSubscription')
  const issueIds = (await tx.select({ id: issues.id }).from(issues).where(eq(issues.workspaceId, workspaceId)).orderBy(issues.id).for('update')).map(row => row.id)
  const botRows = await tx.select({ id: bots.id }).from(bots).where(eq(bots.workspaceId, workspaceId)).for('update')
  const botIds = botRows.map(row => row.id)
  const runOwners = botIds.length || issueIds.length ? await tx.selectDistinct({ userId: agentRuns.userId }).from(agentRuns)
    .where(sql`${botIds.length ? inArray(agentRuns.botId, botIds) : sql`false`} OR ${issueIds.length ? inArray(agentRuns.issueId, issueIds) : sql`false`}`) : []
  // Deleting a task can cascade its Factory task while a Decision still references it.
  await tx.execute(sql`delete from project_decisions where "workspaceId" = ${workspaceId}`)
  // A task deletion can cascade its run before the Artifact's SET NULL action.
  // Its tenant guard must keep rejecting missing/mismatched parents, so remove
  // this tenant's Artifacts before deleting either parent (including Bot-less runs).
  await tx.delete(artifacts).where(eq(artifacts.workspaceId, workspaceId))
  // Rows that reference runs, bots or background tasks without ON DELETE CASCADE go first.
  await tx.execute(sql`delete from suggestion_executions where "workspaceId" = ${workspaceId}`)
  await tx.execute(sql`delete from thread_machines where "workspaceId" = ${workspaceId}`)
  let threads = 0
  if (botIds.length) {
    await tx.execute(sql`delete from thread_machines where "botId" in ${botIds}`)
    threads = (await tx.delete(agentRuns).where(inArray(agentRuns.botId, botIds)).returning({ id: agentRuns.id })).length
  }
  let tasks = 0
  if (issueIds.length) {
    // These historical task tables have neither a tenant column nor an issue FK.
    // Delete only children of the persisted tenant rows locked above.
    await tx.execute(sql`delete from issue_documents where "issueId" in ${issueIds}`)
    await tx.execute(sql`delete from issue_versions where "issueId" in ${issueIds}`)
    await tx.execute(sql`delete from issue_members where "issueId" in ${issueIds}`)
    tasks = (await tx.delete(issues).where(inArray(issues.id, issueIds)).returning({ id: issues.id })).length
  }
  if (teamIds.length) {
    await tx.delete(teamIssueCreateRequests).where(inArray(teamIssueCreateRequests.teamId, teamIds))
    await tx.delete(teamIssuePromotions).where(inArray(teamIssuePromotions.teamId, teamIds))
  }
  // Deleting bots cascades to their chats, desktops, cloud runtimes, agent kit and background tasks.
  const deletedBots = botIds.length ? (await tx.delete(bots).where(eq(bots.workspaceId, workspaceId)).returning({ id: bots.id })).length : 0
  await tx.delete(conversations).where(eq(conversations.workspaceId, workspaceId))
  for (const statement of [
    sql`delete from subagent_events where "workspaceId" = ${workspaceId}`,
    sql`delete from cloud_machines where "workspaceId" = ${workspaceId}`,
    sql`delete from workspace_snapshots where "workspaceId" = ${workspaceId}`,
    sql`delete from workspace_computer_policies where "workspaceId" = ${workspaceId}`,
    sql`delete from credential_fill_leases where workspace_id = ${workspaceId}`,
    sql`delete from credential_challenges where workspace_id = ${workspaceId}`,
    sql`delete from operation_ledger where "workspaceId" = ${workspaceId}`,
  ]) await tx.execute(statement)
  await tx.delete(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId))
  await tx.delete(workspaceCreditGrants).where(eq(workspaceCreditGrants.workspaceId, workspaceId))
  await tx.delete(workspaceBilling).where(eq(workspaceBilling.workspaceId, workspaceId))
  await deleteWorkspaceRows(rawQuery(tx), workspaceId)
  for (const { userId } of runOwners) await ownerListChanged(tx, userId, ['thread_list', 'task_run_list', 'bot_chat_list'])
  await workspaceListChanged(tx, workspaceId, ['issue_list', 'bot_list', 'group_list'])
  return { bots: deletedBots, threads, tasks }
}

async function deleteWorkspaceRecords(actorId: string, workspaceId: string, confirmName: string): Promise<WorkspaceDeletion> {
  z.uuid().parse(workspaceId)
  const typed = z.string().max(200).parse(confirmName).trim()
  let reviewIds: string[] = []
  try { return await workspaceDb.transaction(async tx => {
    const { workspace } = await requireWorkspace(tx, workspaceId, actorId, true)
    // Every account keeps its one personal workspace (decision 2026-11-01-2310); only a team workspace is deleted.
    if (workspace.kind === 'personal') throw new WorkspaceError('workspacePersonalDelete')
    if (typed !== workspace.name) throw new WorkspaceError('workspaceDeleteNameMismatch')
    const before = await workspaceListScopesBeforeChange(tx, workspaceId)
    const teamRows = await tx.select({ id: teams.id }).from(teams).where(eq(teams.workspaceId, workspaceId)).for('update')
    const teamIds = teamRows.map(row => row.id)
    const projectRows = await tx.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, workspaceId))
    const projectIds = [...new Set(projectRows.map(row => row.id))]
    // The machines' sandboxes are killed before their rows go, so no refused deletion may follow: the billing check runs first too.
    const [billing] = await db.select({ status: workspaceBilling.status }).from(workspaceBilling).where(eq(workspaceBilling.workspaceId, workspaceId)).limit(1)
    if (billing?.status && (BILLING_LIVE_STATUSES as readonly string[]).includes(billing.status)) throw new WorkspaceError('workspaceHasActiveSubscription')
    reviewIds = await markReviewSessionsRevoked(pool, { workspaceId }, 'membership_changed')
    // The existing VM teardown retains its kill/retry protocol here. Human
    // gateway close uses the captured IDs after the outer WS transaction.
    await teardownWorkspaceMachines(pool, workspaceId)
    const app = await db.transaction(main => deleteAppData(main, workspaceId, teamIds))

    await tx.delete(teamIssueCreateReceipts).where(eq(teamIssueCreateReceipts.workspaceId, workspaceId))
    await tx.delete(teamIssuePromotionReceipts).where(eq(teamIssuePromotionReceipts.workspaceId, workspaceId))
    await tx.delete(teamIssues).where(eq(teamIssues.workspaceId, workspaceId))
    await tx.delete(teamProjects).where(eq(teamProjects.workspaceId, workspaceId))
    let deletedProjects = 0
    if (projectIds.length) {
      await tx.delete(projectEvents).where(inArray(projectEvents.projectId, projectIds))
      deletedProjects = (await tx.delete(projects).where(inArray(projects.id, projectIds)).returning({ id: projects.id })).length
    }
    if (teamIds.length) await tx.delete(teamMembers).where(inArray(teamMembers.teamId, teamIds))
    const deletedTeams = (await tx.delete(teams).where(eq(teams.workspaceId, workspaceId)).returning({ id: teams.id })).length
    const invitations = (await tx.delete(workspaceInvitations).where(eq(workspaceInvitations.workspaceId, workspaceId)).returning({ id: workspaceInvitations.id })).length
    const members = (await tx.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspaceId)).returning({ id: workspaceMembers.userId })).length
    await tx.delete(workspaceSlugRedirects).where(eq(workspaceSlugRedirects.workspaceId, workspaceId))
    await tx.delete(workspaces).where(eq(workspaces.id, workspaceId))
    await workspaceListScopeChanged(tx, workspaceId, before)

    const [next] = await tx.select({ id: workspaces.id }).from(workspaces)
      .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(and(eq(workspaceMembers.userId, actorId), eq(workspaceMembers.status, 'active'))).orderBy(asc(workspaces.createdAt)).limit(1)
    return {
      deleted: { ...app, projects: deletedProjects, teams: deletedTeams, invitations, members },
      nextWorkspaceId: next?.id ?? null,
    }
  }) } finally { await drainRevokedReviewSessions(pool, reviewIds) }
}

/** Durable journal row owned by the application database. */
interface WorkspaceDeletionJob {
  id: string
  workspaceId: string
  requestedBy: string
  stage: 'requested' | 'prepared' | 'main_deleted' | 'workspace_deleted' | 'completed' | 'cancelled'
  teamIds: string[] | null
  projectIds: string[] | null
  deletedCounts: Record<string, number>
}

type WorkspaceDeletionCounts = WorkspaceDeletion['deleted']
type WorkspaceDeletionAppCounts = Awaited<ReturnType<typeof deleteAppData>>
type Queryable = Pick<PoolClient, 'query'>

export class WorkspaceDeletionBusy extends Error {
  constructor() { super('workspaceDeletionBusy') }
}
export class WorkspaceDeletionLockLost extends Error {
  constructor() { super('workspaceDeletionLockLost') }
}

/** Workspace jobs use their own advisory-lock namespace and physical session. */
async function acquireWorkspaceDeletionLock(database: Pool, id: string) {
  const sessions = new Pool({ ...directPoolOptions(database.options), max: 1, connectionTimeoutMillis: 5_000, application_name: 'mikka-workspace-deletion' })
  const client = await sessions.connect().catch(async error => { await sessions.end(); throw error })
  let lost = false, closed: Promise<void> | undefined
  const invalidate = () => { lost = true }
  client.on('error', invalidate); client.on('end', invalidate)
  sessions.on('error', invalidate)
  const assertHeld = () => { if (lost) throw new WorkspaceDeletionLockLost() }
  const rethrow = async (error: unknown): Promise<never> => {
    if (!lost) try { await client.query('SELECT 1') } catch { invalidate() }
    assertHeld()
    throw error
  }
  const close = () => closed ??= (async () => {
    try { await client.end() }
    finally {
      client.release(true); await sessions.end()
      client.off('error', invalidate); client.off('end', invalidate)
    }
  })()
  try {
    const locked = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`mikka-workspace-deletion-job:${id}`])
    assertHeld()
    if (!locked.rows[0]?.locked) throw new WorkspaceDeletionBusy()
    return { client, assertHeld, rethrow, close }
  } catch (error) { await close(); throw error }
}

const jobColumns = 'id,"workspaceId","requestedBy",stage,"teamIds","projectIds","deletedCounts"'
async function loadWorkspaceDeletionJob(database: Queryable, id: string): Promise<WorkspaceDeletionJob | null> {
  return ((await database.query<WorkspaceDeletionJob>(`SELECT ${jobColumns} FROM workspace_deletion_jobs WHERE id=$1`, [id])).rows[0] ?? null)
}
async function loadWorkspaceDeletionJobForWorkspace(database: Queryable, workspaceId: string): Promise<WorkspaceDeletionJob | null> {
  return ((await database.query<WorkspaceDeletionJob>(`SELECT ${jobColumns} FROM workspace_deletion_jobs WHERE "workspaceId"=$1 AND stage<>'cancelled'`, [workspaceId])).rows[0] ?? null)
}

/** Re-check the original authorization before any irreversible step. */
async function validateWorkspaceDeletionRequest(actorId: string, workspaceId: string, confirmName: string) {
  await workspaceDb.transaction(async tx => {
    const { workspace } = await requireWorkspace(tx, workspaceId, actorId, true)
    if (workspace.kind === 'personal') throw new WorkspaceError('workspacePersonalDelete')
    if (confirmName !== workspace.name) throw new WorkspaceError('workspaceDeleteNameMismatch')
    const [billing] = await db.select({ status: workspaceBilling.status }).from(workspaceBilling).where(eq(workspaceBilling.workspaceId, workspaceId)).limit(1)
    if (billing?.status && (BILLING_LIVE_STATUSES as readonly string[]).includes(billing.status)) throw new WorkspaceError('workspaceHasActiveSubscription')
  })
}

/** Cancel only while the request is still reversible; a prepared frozen scope never expands. */
async function cancelUnpreparedWorkspaceDeletion(id: string) {
  await workspacePool.query('DELETE FROM account_deletion_workspace_guards WHERE "jobId"=$1', [id])
  await pool.query(`UPDATE workspace_deletion_jobs SET stage='cancelled',"cancelledAt"=now(),"nextAttemptAt"=NULL,"retentionUntil"=now()+interval '90 days',"updatedAt"=now()
    WHERE id=$1 AND stage='requested'`, [id])
}

/** Freeze Team/Project scope and install the durable Workspace write barrier. */
async function prepareWorkspaceDeletion(job: WorkspaceDeletionJob) {
  try {
    return await workspaceDb.transaction(async tx => {
      const { workspace } = await requireWorkspace(tx, job.workspaceId, job.requestedBy, true)
      if (workspace.kind === 'personal') throw new WorkspaceError('workspacePersonalDelete')
      // Freezing Team/Project identity must not race an already-open writer:
      // SHARE ROW EXCLUSIVE waits for ROW EXCLUSIVE writers and blocks later ones
      // until the durable barrier commits in this same transaction.
      await tx.execute(sql`LOCK TABLE mikka_teams, workspace_projects IN SHARE ROW EXCLUSIVE MODE`)
      // A mixed legacy/journal race may commit the old direct deletion after the
      // first authorization read but before this lock is acquired. Re-read the
      // same authority under the freeze lock; a vanished workspace cancels the
      // stale journal instead of freezing an empty scope and fabricating zeros.
      await requireWorkspace(tx, job.workspaceId, job.requestedBy, true, undefined, 'share')
      const teamRows = await tx.select({ id: teams.id }).from(teams).where(eq(teams.workspaceId, job.workspaceId)).for('update')
      const teamIds = teamRows.map(row => row.id)
      const projectRows = await tx.select({ id: projects.id }).from(projects).where(eq(projects.workspaceId, job.workspaceId)).for('update')
      const projectIds = [...new Set(projectRows.map(row => row.id))]
      const [billing] = await db.select({ status: workspaceBilling.status }).from(workspaceBilling).where(eq(workspaceBilling.workspaceId, job.workspaceId)).limit(1)
      if (billing?.status && (BILLING_LIVE_STATUSES as readonly string[]).includes(billing.status)) throw new WorkspaceError('workspaceHasActiveSubscription')
      await tx.execute(sql`INSERT INTO account_deletion_workspace_guards("workspaceId","jobId") VALUES(${job.workspaceId}::uuid,${job.id}::uuid) ON CONFLICT ("workspaceId") DO NOTHING`)
      const guard = (await tx.execute<{ jobId: string }>(sql`SELECT "jobId" FROM account_deletion_workspace_guards WHERE "workspaceId"=${job.workspaceId}::uuid`)).rows[0]
      if (guard?.jobId !== job.id) throw new Error('workspaceDeletionBarrierConflict')
      return { teamIds, projectIds }
    })
  } catch (error) {
    if (error instanceof WorkspaceError) {
      await cancelUnpreparedWorkspaceDeletion(job.id)
      return null
    }
    throw error
  }
}

/** APP row deletion and its original count receipt are one application-database commit. */
async function deleteWorkspaceApplicationData(job: WorkspaceDeletionJob, lease: PoolClient): Promise<WorkspaceDeletionAppCounts> {
  let reviewIds: string[] = []
  try {
    reviewIds = await markReviewSessionsRevoked(lease, { workspaceId: job.workspaceId }, 'membership_changed')
    await teardownWorkspaceMachinesWithClient(lease, job.workspaceId)
    return await drizzle(lease, { schema: appSchema }).transaction(async main => {
      const deleted = await deleteAppData(main, job.workspaceId, job.teamIds ?? [])
      await main.execute(sql`UPDATE workspace_deletion_jobs SET stage='main_deleted',"mainDeletedAt"=now(),"deletedCounts"=${JSON.stringify(deleted)}::jsonb,"nextAttemptAt"=now(),"updatedAt"=now() WHERE id=${job.id}::uuid AND stage='prepared'`)
      return deleted
    })
  } finally { await drainRevokedReviewSessions(lease, reviewIds) }
}

/** Workspace row deletion writes the four original counts onto the barrier receipt in the same commit. */
async function deleteWorkspaceScope(job: WorkspaceDeletionJob, app: WorkspaceDeletionAppCounts): Promise<WorkspaceDeletionCounts> {
  const receipt = (await workspacePool.query<{ deletedCounts: WorkspaceDeletionCounts | null; committedAt: Date | null }>(
    'SELECT "deletedCounts","committedAt" FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2', [job.workspaceId, job.id])).rows[0]
  if (receipt?.committedAt && receipt.deletedCounts) return receipt.deletedCounts
  const teamIds = job.teamIds ?? []
  const projectIds = job.projectIds ?? []
  return await workspaceDb.transaction(async tx => {
    // The exclusive APP job lease serializes resumers. This transaction holds
    // only the scoped cleanup capability, so a consolidated WS connection never
    // waits on that same lease. The fence still checks this physical backend.
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${`mikka-deletion-scope:${job.id}`},0))`)
    const before = await workspaceListScopesBeforeChange(tx, job.workspaceId)
    const [scope] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, job.workspaceId)).limit(1)
    const [requester] = await tx.select({ name: workspaceMembers.name }).from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, job.workspaceId), eq(workspaceMembers.userId, job.requestedBy), eq(workspaceMembers.status, 'active'))).limit(1)
    if (!scope || !requester) throw new Error('workspaceDeletionRequesterMissing')
    await enqueueWorkspaceAudit(tx, { workspaceId: job.workspaceId,
      actor: { type: 'user', id: job.requestedBy, name: requester.name }, action: 'workspace.deleted',
      target: { type: 'workspace', id: job.workspaceId, label: scope.name } })
    await tx.delete(teamIssueCreateReceipts).where(eq(teamIssueCreateReceipts.workspaceId, job.workspaceId))
    await tx.delete(teamIssuePromotionReceipts).where(eq(teamIssuePromotionReceipts.workspaceId, job.workspaceId))
    await tx.delete(teamIssues).where(eq(teamIssues.workspaceId, job.workspaceId))
    await tx.delete(teamProjects).where(eq(teamProjects.workspaceId, job.workspaceId))
    let deletedProjects = 0
    if (projectIds.length) {
      await tx.delete(projectEvents).where(inArray(projectEvents.projectId, projectIds))
      deletedProjects = (await tx.delete(projects).where(inArray(projects.id, projectIds)).returning({ id: projects.id })).length
    }
    if (teamIds.length) await tx.delete(teamMembers).where(inArray(teamMembers.teamId, teamIds))
    const deletedTeams = teamIds.length ? (await tx.delete(teams).where(inArray(teams.id, teamIds)).returning({ id: teams.id })).length : 0
    const invitations = (await tx.delete(workspaceInvitations).where(eq(workspaceInvitations.workspaceId, job.workspaceId)).returning({ id: workspaceInvitations.id })).length
    const members = (await tx.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, job.workspaceId)).returning({ id: workspaceMembers.userId })).length
    await tx.delete(workspaceSlugRedirects).where(eq(workspaceSlugRedirects.workspaceId, job.workspaceId))
    await tx.delete(workspaces).where(eq(workspaces.id, job.workspaceId))
    await workspaceListScopeChanged(tx, job.workspaceId, before)
    const counts: WorkspaceDeletionCounts = { ...app, projects: deletedProjects, teams: deletedTeams, invitations, members }
    const written = (await tx.execute(sql`UPDATE account_deletion_workspace_guards SET "deletedCounts"=${JSON.stringify(counts)}::jsonb,"committedAt"=now()
      WHERE "workspaceId"=${job.workspaceId}::uuid AND "jobId"=${job.id}::uuid RETURNING "jobId"`)).rows.length
    if (!written) throw new Error('workspaceDeletionBarrierMissing')
    return counts
  })
}

async function nextWorkspaceAfterDeletion(workspaceId: string, actorId: string) {
  const [next] = await workspaceDb.select({ id: workspaces.id }).from(workspaces)
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(eq(workspaceMembers.userId, actorId), eq(workspaceMembers.status, 'active'), ne(workspaces.id, workspaceId))).orderBy(asc(workspaces.createdAt)).limit(1)
  return next?.id ?? null
}

async function completeWorkspaceDeletion(job: WorkspaceDeletionJob): Promise<WorkspaceDeletion> {
  const deleted = job.deletedCounts as WorkspaceDeletionCounts
  const result = { deleted, nextWorkspaceId: await nextWorkspaceAfterDeletion(job.workspaceId, job.requestedBy) }
  await pool.query(`UPDATE workspace_deletion_jobs SET stage='completed',"completedAt"=now(),"nextAttemptAt"=NULL,"retentionUntil"=now()+interval '90 days',"updatedAt"=now()
    WHERE id=$1 AND stage='workspace_deleted'`, [job.id])
  await workspacePool.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2', [job.workspaceId, job.id])
  await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ workspaceId: job.workspaceId })
  return result
}

/** Resume the durable stages without re-authorizing or re-freezing a prepared scope. */
export async function resumeWorkspaceDeletion(id: string): Promise<WorkspaceDeletion> {
  z.uuid().parse(id)
  const { client: lease, close, assertHeld, rethrow } = await acquireWorkspaceDeletionLock(pool, id)
  try {
    let job = await loadWorkspaceDeletionJob(lease, id)
    if (!job) throw new Error('workspaceDeletionUnavailable')
    if (job.stage === 'cancelled') throw new Error('workspaceDeletionCancelled')
    if (job.stage === 'completed') return await completeWorkspaceDeletion(job)
    assertHeld()
    if (job.stage === 'requested') {
      const prepared = await prepareWorkspaceDeletion(job)
      assertHeld()
      if (!prepared) throw new Error('workspaceDeletionCancelled')
      const workspaceId = job.workspaceId
      await drizzle(lease, { schema: appSchema }).transaction(async main => {
        // WS scope/barrier commits first, preserving WS -> APP lock order.
        // A trigger alone cannot see an INSERT that has not committed yet.
        // Drain every table the real APP cleanup owns (including FK children),
        // then publish prepared in this same commit before queued writers run.
        const statements = await workspaceDeletionStatements(rawQuery(main), workspaceId)
        const tables = [...new Set([...statements.map(statement => statement.table), 'coding_review_sessions'])].sort()
        await main.execute(sql`LOCK TABLE ${sql.join(tables.map(table => sql.identifier(table)), sql`, `)} IN SHARE ROW EXCLUSIVE MODE`)
        await main.execute(sql`UPDATE workspace_deletion_jobs SET stage='prepared',"preparedAt"=now(),"teamIds"=${sql.param(prepared.teamIds)}::uuid[],"projectIds"=${sql.param(prepared.projectIds)}::uuid[],"nextAttemptAt"=now(),"updatedAt"=now()
          WHERE id=${id}::uuid AND stage='requested'`)
      })
      job = { ...job, stage: 'prepared', teamIds: prepared.teamIds, projectIds: prepared.projectIds }
    }
    if (job.stage === 'prepared') {
      assertHeld()
      const app = await deleteWorkspaceApplicationData(job, lease)
      assertHeld()
      job = { ...job, stage: 'main_deleted', deletedCounts: app }
    }
    if (job.stage === 'main_deleted') {
      assertHeld()
      const counts = await deleteWorkspaceScope(job, job.deletedCounts as WorkspaceDeletionAppCounts)
      assertHeld()
      await pool.query(`UPDATE workspace_deletion_jobs SET stage='workspace_deleted',"workspaceDeletedAt"=now(),"deletedCounts"=$2::jsonb,"nextAttemptAt"=now(),"updatedAt"=now()
        WHERE id=$1 AND stage='main_deleted'`, [id, JSON.stringify(counts)])
      job = { ...job, stage: 'workspace_deleted', deletedCounts: counts }
    }
    if (job.stage === 'workspace_deleted') {
      assertHeld()
      return await completeWorkspaceDeletion(job)
    }
    throw new Error('workspaceDeletionUnavailable')
  } catch (error) { return await rethrow(error) } finally { await close() }
}

/**
 * 删除工作区. The first request writes a durable journal before any destructive
 * step; the consumer then resumes that journal across the APP/Workspace commit
 * boundary instead of relying on a transaction row lock that dies with the process.
 */
export async function deleteWorkspaceData(actorId: string, workspaceId: string, confirmName: string): Promise<WorkspaceDeletion> {
  z.uuid().parse(workspaceId)
  const typed = z.string().max(200).parse(confirmName).trim()
  let job = await loadWorkspaceDeletionJobForWorkspace(pool, workspaceId)
  // A caller can never borrow another requester's still-reversible journal.
  // Once prepared, the frozen scope itself is the authority and never expands.
  if (job?.stage === 'requested') await validateWorkspaceDeletionRequest(actorId, workspaceId, typed)
  if (!job) {
    if (!(await serverFlagEnabled('mikka-workspace-deletion-journal', actorId))) {
      const deletion = await deleteWorkspaceRecords(actorId, workspaceId, confirmName)
      await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ workspaceId })
      return deletion
    }
    await validateWorkspaceDeletionRequest(actorId, workspaceId, typed)
    const id = randomUUID()
    const inserted = await pool.query<{ id: string }>(`INSERT INTO workspace_deletion_jobs(id,"workspaceId","requestedBy","authorizationVersion","authorizedAt","nextAttemptAt")
      VALUES($1,$2,$3,1,now(),now()) ON CONFLICT ("workspaceId") WHERE stage <> 'cancelled' DO NOTHING RETURNING id`, [id, workspaceId, actorId])
    job = inserted.rows[0]
      ? await loadWorkspaceDeletionJob(pool, inserted.rows[0].id)
      : await loadWorkspaceDeletionJobForWorkspace(pool, workspaceId)
    if (!job) throw new Error('workspaceDeletionUnavailable')
    armDueTimerSoon('account-deletions')
  }
  return await resumeWorkspaceDeletion(job.id)
}
/** Drain due journals on the existing account-deletions timer; no second scheduler. */
export async function sweepWorkspaceDeletions() {
  const due = (await pool.query<{ id: string }>(`SELECT id FROM workspace_deletion_jobs
    WHERE stage NOT IN ('completed','cancelled') AND "nextAttemptAt" IS NOT NULL AND "nextAttemptAt" <= now()
    ORDER BY "nextAttemptAt",id LIMIT 5`)).rows
  let completed = 0, pending = 0
  for (const { id } of due) {
    try { await resumeWorkspaceDeletion(id); completed++ }
    catch (error) {
      pending++
      if (!(error instanceof WorkspaceDeletionBusy)) await pool.query(`UPDATE workspace_deletion_jobs SET "nextAttemptAt"=now()+interval '1 hour',"updatedAt"=now() WHERE id=$1 AND stage NOT IN ('completed','cancelled')`, [id])
    }
  }
  const expired = (await pool.query<{ id: string; workspaceId: string }>(`SELECT id,"workspaceId" FROM workspace_deletion_jobs
    WHERE stage IN ('completed','cancelled') AND "retentionUntil" <= now() ORDER BY "retentionUntil",id LIMIT 5`)).rows
  for (const row of expired) {
    await workspacePool.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2', [row.workspaceId, row.id])
    await pool.query('DELETE FROM workspace_deletion_jobs WHERE id=$1', [row.id])
  }
  return { scanned: due.length, completed, pending, expired: expired.length }
}
