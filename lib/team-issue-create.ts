import 'server-only'
import { createHash } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { issueListScopesBeforeChange, issueListScopeChanged } from '@/lib/live/lists'
import { issues, issueVersions, teamIssueCreateRequests } from '@/lib/db/schema'
import { workspaceDb } from '@/lib/workspace-db'
import { withTeamWorkspace } from '@/lib/team-workspace'
import { ActionFailureError } from '@/lib/action-error'
import { teams, teamIssues, teamIssueCreateReceipts } from '@/lib/db/team-schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { createIssueForUserInTransaction } from '@/lib/issue-create'
import { lockTeamRelations } from '@/lib/team-access'
import type { ActivityActor } from '@/lib/activity-actor'
import { taskIdentifiers } from '@/lib/task-identifier-server'
import type { CreateOnlyCommand } from '@/lib/task-create-command'

type TeamTaskInput = Pick<CreateOnlyCommand, 'requestId' | 'title' | 'content' | 'status' | 'priority'> & { teamId: string }
type WorkspaceTx = Parameters<Parameters<typeof workspaceDb.transaction>[0]>[0]
class TeamCreateError extends Error { constructor(readonly code: 'teamIssueAccessDenied' | 'teamIssueRequestConflict' | 'teamIssueChanged') { super(code) } }

const receiptColumns = { id: issues.id, userId: issues.userId, scope: issues.scope, issuedIdentifier: issues.issuedIdentifier }

async function taskReceipt(issue: Pick<typeof issues.$inferSelect, keyof typeof receiptColumns>, executor: Pick<typeof db, 'select' | 'execute'>) {
  const { id, userId, scope, issuedIdentifier } = issue
  const identifier = issuedIdentifier ?? (await taskIdentifiers([{ id, ownerId: userId, scope }], executor)).get(id)
  return { taskId: id, identifier }
}

async function lockAllowedTeam(tx: WorkspaceTx, userId: string, teamId: string, workspaceId: string) {
  await lockTeamRelations(tx)
  const [team] = await tx.select({ id: teams.id, workspaceId: teams.workspaceId }).from(teams)
    .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, teams.workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active')))
    .where(and(eq(teams.id, teamId), isNull(teams.archivedAt))).for('share').limit(1)
  if (!team || team.workspaceId !== workspaceId) throw new TeamCreateError('teamIssueAccessDenied')
  return team
}

/** The team supplies a verified workspace before the application insert.
 * A retry reconciles the separate relation receipt without changing ownership.
 * requestId is an idempotency key; provider synchronization stays disabled. */
export async function createTeamIssueForUser(userId: string, input: TeamTaskInput, actor: ActivityActor, workspaceId: string) {
  const { requestId, teamId, title, content, status, priority } = input
  if (content.type !== 'doc' || JSON.stringify(content).length > 250_000) return { error: 'teamIssueInvalid' as const }
  // Stored request fingerprints depend on this exact field order.
  const fields = { title, content, status, priority }
  const fingerprint = createHash('sha256').update(JSON.stringify({ teamId, ...fields })).digest('hex')
  let promotionStarted = false
  try {
    const issueId = await withTeamWorkspace(userId, teamId, async workspace => {
      const team = await lockAllowedTeam(workspace, userId, teamId, workspaceId)
      const [receipt] = await workspace.select().from(teamIssueCreateReceipts).where(eq(teamIssueCreateReceipts.requestId, requestId)).for('update')
      if (receipt && (receipt.teamId !== teamId || receipt.workspaceId !== team.workspaceId || receipt.ownerId !== userId)) throw new TeamCreateError('teamIssueRequestConflict')
      const id = await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`team-issue-create:${requestId}`}, 0))`)
        const [old] = await tx.select().from(teamIssueCreateRequests).where(eq(teamIssueCreateRequests.requestId, requestId)).for('update')
        if (old) {
          if (old.ownerId !== userId || old.teamId !== teamId || old.fingerprint !== fingerprint) throw new TeamCreateError('teamIssueRequestConflict')
          const [prior] = await tx.select({ workspaceId: issues.workspaceId, ownershipState: issues.ownershipState }).from(issues).where(eq(issues.id, old.issueId)).for('share')
          if (!prior || prior.ownershipState !== 'bound' || prior.workspaceId !== team.workspaceId) throw new TeamCreateError('teamIssueChanged')
          return old.issueId
        }
        // A caller's outer application transaction may have rolled back
        // after the workspace receipt committed. Reuse its reserved identity.
        const id = receipt?.issueId ?? crypto.randomUUID()
        const issue = await createIssueForUserInTransaction(tx, userId, fields, actor, { workspaceId: team.workspaceId, id })
        if (!issue) throw new TeamCreateError('teamIssueRequestConflict')
        await tx.insert(teamIssueCreateRequests).values({ requestId, issueId: id, ownerId: userId, teamId, fingerprint })
        return id
      })
      if (receipt && (receipt.issueId !== id || receipt.teamId !== teamId || receipt.workspaceId !== team.workspaceId || receipt.ownerId !== userId)) throw new TeamCreateError('teamIssueRequestConflict')
      if (!receipt) await workspace.insert(teamIssues).values({ issueId: id, teamId, workspaceId: team.workspaceId, userId }).onConflictDoNothing()
      const [link] = await workspace.select().from(teamIssues).where(eq(teamIssues.issueId, id)).for('update')
      if (!link || link.teamId !== teamId || link.workspaceId !== team.workspaceId || link.userId !== userId) throw new TeamCreateError('teamIssueChanged')
      if (!receipt) await workspace.insert(teamIssueCreateReceipts).values({ requestId, issueId: id, teamId, workspaceId: team.workspaceId, ownerId: userId })
      return id
    }, workspaceId)
    return await withTeamWorkspace(userId, teamId, async workspace => {
      const team = await lockAllowedTeam(workspace, userId, teamId, workspaceId)
      const [link] = await workspace.select().from(teamIssues).where(eq(teamIssues.issueId, issueId)).for('update')
      if (!link || link.teamId !== teamId || link.workspaceId !== team.workspaceId || link.userId !== userId) throw new TeamCreateError('teamIssueChanged')
      promotionStarted = true
      return db.transaction(async tx => {
        const [request] = await tx.select().from(teamIssueCreateRequests).where(eq(teamIssueCreateRequests.requestId, requestId)).for('update')
        const [issue] = await tx.select({ ...receiptColumns, workspaceId: issues.workspaceId, ownershipState: issues.ownershipState,
          linearSyncBlocked: issues.linearSyncBlocked, revision: issues.revision }).from(issues).where(eq(issues.id, issueId)).for('update')
        if (!request || request.ownerId !== userId || request.issueId !== issueId || request.teamId !== teamId || request.fingerprint !== fingerprint || !issue || issue.userId !== userId || issue.ownershipState !== 'bound' || issue.workspaceId !== team.workspaceId || !issue.linearSyncBlocked) throw new TeamCreateError('teamIssueChanged')
        if (request.status === 'complete') return taskReceipt(issue, tx)
        if (issue.revision !== 1) throw new TeamCreateError('teamIssueChanged')
        // The workspace transaction still holds membership and relation locks.
        // Bind the transaction-local database fence to exactly this task.
        await tx.execute(sql`select set_config('mikka.team_scope_verified', ${issueId}, true), set_config('mikka.team_scope_team', ${teamId}, true), set_config('mikka.team_scope_request', ${requestId}, true)`)
        const previousLists = await issueListScopesBeforeChange(issue)
        const [saved] = await tx.update(issues).set({ linearSyncPolicy: 'disabled', linearSyncBlocked: true, scopeSetBy: 'user', scopeConfidence: null, revision: 2, updatedAt: new Date() }).where(eq(issues.id, issueId)).returning()
        await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId, userId, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...actor })
        await tx.update(teamIssueCreateRequests).set({ status: 'complete' }).where(eq(teamIssueCreateRequests.requestId, requestId))
        await issueListScopeChanged(tx, issueId, previousLists)
        return taskReceipt(saved, tx)
      })
    }, workspaceId)
  } catch (error) {
    if (error instanceof TeamCreateError) return { error: error.code, requestId }
    if (error instanceof ActionFailureError && (error.code === 'workspaceAccessDenied' || error.code === 'teamIssueAccessDenied')) return { error: 'teamIssueAccessDenied' as const, requestId }
    // An application commit can succeed even if a database connection loses
    // its response. Reconcile before reporting a failure; never create a new
    // request ID for an uncertain result.
    if (promotionStarted) {
      try {
        const [request] = await db.select().from(teamIssueCreateRequests).where(eq(teamIssueCreateRequests.requestId, requestId)).limit(1)
        if (request?.ownerId === userId && request.fingerprint === fingerprint && request.status === 'complete') {
          const [issue] = await db.select(receiptColumns).from(issues).where(and(eq(issues.id, request.issueId), eq(issues.userId, userId))).limit(1)
          if (issue) return await taskReceipt(issue, db)
        }
      } catch { return { error: 'teamIssueOutcomeUnknown' as const, requestId } }
      // A read can observe preparing while the commit is still resolving.
      return { error: 'teamIssueOutcomeUnknown' as const, requestId }
    }
    console.error('Team task creation failed')
    return { error: 'teamIssueRetry' as const, requestId }
  }
}
