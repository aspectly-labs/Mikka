import 'server-only'
import { and, desc, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { db } from './db'
import { agentRuns, agents, issues } from './db/schema'
import type { IssuePullRequest } from './issue-metadata'
import { issueMetadataSql } from './task-list-filters'
import type { RequestWorkspaceUser } from './request-workspace'
import { issueVisibility } from './issue-visibility'

/**
 * The hover card's light read (#2935): enough to name the task and say where
 * the thread stands, without the conversation. Only fields already served to
 * list surfaces; the route caches the projection for 30 seconds.
 */
export interface ThreadPreview {
  issueId: string
  title: string | null
  issueStatus: string | null
  runId: string
  runStatus: string
  outcome: string | null
  lastReply: string | null
  lastReplyAt: string | null
  updatedAt: string
  /** The agent the newest run names — the hover card's 负责 agent (#2930). */
  agentName: string | null
  /** The task's listed pull request, when it has one. */
  pullRequest: { url: string; state: string; title: string | null } | null
}

export async function readThreadPreview(user: RequestWorkspaceUser, issueId: string): Promise<ThreadPreview | null> {
  const { predicate } = await issueVisibility(user)
  const [row] = await db.select({
    title: issues.title, issueStatus: issues.status, runId: agentRuns.id, runStatus: agentRuns.status,
    outcome: agentRuns.outcome, lastReply: agentRuns.lastReply, lastReplyAt: agentRuns.lastReplyAt,
    updatedAt: sql`greatest(${issues.updatedAt}, ${agentRuns.updatedAt})`.mapWith(agentRuns.updatedAt),
    agentName: agents.name,
    pullRequests: sql<IssuePullRequest[] | null>`${issueMetadataSql}->'pullRequests'`,
  }).from(issues)
    .innerJoin(agentRuns, and(eq(agentRuns.issueId, issues.id), eq(agentRuns.workspaceId, issues.workspaceId)))
    .leftJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(and(predicate, eq(issues.id, issueId), eq(agentRuns.userId, user.id),
      isNotNull(agentRuns.threadId), ne(agentRuns.kind, 'group_chat')))
    .orderBy(desc(agentRuns.createdAt)).limit(1)
  if (!row) return null
  const { pullRequests, lastReplyAt, updatedAt, ...preview } = row
  const pullRequest = pullRequests?.find(item => item.state === 'open' || item.state === 'draft') ?? pullRequests?.[0] ?? null
  return {
    issueId, ...preview, lastReplyAt: lastReplyAt?.toISOString() ?? null, updatedAt: updatedAt.toISOString(),
    pullRequest: pullRequest ? { url: pullRequest.url, state: pullRequest.state, title: pullRequest.title ?? null } : null,
  }
}
