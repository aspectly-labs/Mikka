import 'server-only'
import { pool } from '../db'
import { listNeedsYou, type NeedsYouItem } from '../needs-you'
import { tokenScopeFilter } from '../tokens/scope'

/**
 * The Coordinator's cross-thread overview (#2935): every open needs-you item,
 * the work still in flight, and the pull requests the person's runs published.
 * Projection only — the sources (runs, publications, pending actions, factory
 * flow) stay the single state.
 */
export interface CoordinatorOverview {
  needsYou: NeedsYouItem[]
  running: { runId: string; threadId: string | null; issueId: string | null; title: string | null; status: string; updatedAt: string }[]
  pullRequests: {
    issueId: string
    title?: string | null
    branch: string | null
    url: string | null
    state: string | null
    status: string
    additions?: number | null
    deletions?: number | null
    updatedAt: string
  }[]
}

interface OverviewUser { id: string }

export async function readCoordinatorOverview(user: OverviewUser, workspaceId?: string): Promise<CoordinatorOverview> {
  // The token's workspace filters inside the queries, before the row cap:
  // twenty newer foreign rows must not starve a scoped caller's own work.
  // A caller naming a workspace narrows further — it can never widen the token.
  const [runScope, publicationScope] = await Promise.all([
    tokenScopeFilter(user, 'r."workspaceId"', 2),
    tokenScopeFilter(user, 'i."workspaceId"', 2),
  ])
  // The named workspace narrows the section that asked (the Crew pane's pulls);
  // needs-you and running keep the token's scope. The placeholder follows the
  // scope clause's own params — a browser session adds none, so $2 it is.
  const named = workspaceId ? ` AND i."workspaceId" = $${2 + publicationScope.params.length}` : ''
  const namedParams = workspaceId ? [workspaceId] : []
  const [needsYou, running, pullRequests] = await Promise.all([
    listNeedsYou(user),
    pool.query<{ runId: string; threadId: string | null; issueId: string | null; title: string | null; status: string; updatedAt: Date }>(
      `SELECT r.id AS "runId", r.thread_id AS "threadId", r."issueId", coalesce(r.title,i.title) AS title, r.status, r."updatedAt"
       FROM agent_runs r LEFT JOIN issues i ON i.id = r."issueId"
       WHERE r."userId" = $1 AND r.status IN ('queued', 'running')${runScope.sql}
       ORDER BY r."updatedAt" DESC LIMIT 20`, [user.id, ...runScope.params]),
    pool.query<{
      issueId: string
      issueTitle: string | null
      branch: string | null
      pullRequest: { url?: string; state?: string; title?: string; additions?: number; deletions?: number } | null
      status: string
      updatedAt: Date
    }>(
      `SELECT p."issueId", i.title AS "issueTitle", p.branch, p."pullRequest", p.status, p."updatedAt"
       FROM run_publications p LEFT JOIN issues i ON i.id = p."issueId"
       WHERE p."userId" = $1 AND p."pullRequest" IS NOT NULL AND p.status <> 'skipped'${publicationScope.sql}${named}
       ORDER BY p."updatedAt" DESC LIMIT 20`, [user.id, ...publicationScope.params, ...namedParams]),
  ])
  return {
    needsYou,
    running: running.rows.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() })),
    pullRequests: pullRequests.rows.map(row => ({
      issueId: row.issueId,
      title: row.pullRequest?.title ?? row.issueTitle ?? null,
      branch: row.branch,
      url: row.pullRequest?.url ?? null,
      state: row.pullRequest?.state ?? null,
      status: row.status,
      additions: typeof row.pullRequest?.additions === 'number' ? row.pullRequest.additions : null,
      deletions: typeof row.pullRequest?.deletions === 'number' ? row.pullRequest.deletions : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
  }
}
