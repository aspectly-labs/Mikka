import 'server-only'
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { workspaceDb } from '@/lib/workspace-db'
import { teamIssues } from '@/lib/db/team-schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import type { TeamScope } from '@/lib/team-access'
import { isIssueTeamAccessAllowed } from './issue-team-access-policy'

/** The caller resolves this exact pair from the current operation's accessible teams. */
export async function issueTeamScope(team: TeamScope) {
  const ids: string[] = []
  let after: string | undefined
  for (;;) {
    const page = await workspaceDb.select({ issueId: teamIssues.issueId }).from(teamIssues)
      .where(and(eq(teamIssues.teamId, team.id), eq(teamIssues.workspaceId, team.workspaceId),
        after ? gt(teamIssues.issueId, after) : undefined))
      .orderBy(asc(teamIssues.issueId)).limit(128)
    for (const row of page) ids.push(row.issueId)
    if (page.length < 128) return ids
    after = page[page.length - 1].issueId
  }
}

const links = alias(teamIssues, 'l'), members = alias(workspaceMembers, 'm')
function linkMembership(userId: string) {
  return and(eq(members.workspaceId, links.workspaceId), eq(members.userId, userId), eq(members.status, 'active'))
}

/** Telegram checks membership in the link's workspace, even if its team has moved. */
export async function permittedTeamIssueIds(userId: string, issueIds: string[]) {
  if (!issueIds.length) return new Set<string>()
  const rows = await workspaceDb.select({ id: links.issueId, member: sql<boolean>`${members.userId} is not null` }).from(links)
    .leftJoin(members, linkMembership(userId)).where(inArray(links.issueId, issueIds))
  const access = new Map(rows.map(row => [row.id, row.member]))
  return new Set(issueIds.filter(id => {
    const member = access.get(id.toLowerCase())
    return isIssueTeamAccessAllowed({ linked: member !== undefined, allowed: member === true })
  }))
}

export async function issueTeamAccess(issueId: string, userId: string) {
  // This exact-link gate is read on every detail operation. Short aliases keep
  // its unchanged membership and tenant checks bounded on the wire.
  const [link] = await workspaceDb.select({ teamId: links.teamId, workspaceId: links.workspaceId, memberId: members.userId }).from(links)
    .leftJoin(members, linkMembership(userId))
    .where(eq(links.issueId, issueId)).limit(1)
  if (!link) return { teamId: null, workspaceId: null, allowed: false, linked: false }
  // A revoked or foreign link remains visible to the caller's scope check;
  // the LEFT JOIN reads its current membership in the same statement.
  return { teamId: link.teamId, workspaceId: link.workspaceId, allowed: link.memberId !== null, linked: true }
}
