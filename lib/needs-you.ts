import 'server-only'
import { sql } from 'drizzle-orm'
import { db, pool } from './db'
import { agentRuns } from './db/schema'
import { ORIGIN, PARENT } from './threads/history-sql'
import { namedOutsideToken } from './tokens/scope'
import { tokenWorkspace } from './tokens/principal'
import { readFactoryFlowStates } from './factory/public-flow'

/**
 * One needs-you projection over the live sources (issue #2935): questions from
 * the factory flow, limits from quota-paused runs (lib/run-quota.ts). Nothing
 * waits for a permission approval (ADR 2026-11-27-1615).
 * It projects only; no second state is stored or derived.
 */
export interface NeedsYouItem {
  kind: 'question' | 'limit'
  /** A question can precede the first execution of its task. */
  issueId: string | null
  threadId: string | null
  createdAt: string
  /** The source's own kind: the factory needsYou kind, or the pause reason. */
  detail: string | null
}

interface NeedsYouUser { id: string; [tokenWorkspace]?: string }

export async function listNeedsYou(user: NeedsYouUser): Promise<NeedsYouItem[]> {
  const items: NeedsYouItem[] = []
  // Every factory task that can still call the person back — including
  // clarification and specification-review tasks waiting before a candidate.
  // readFactoryFlowStates owns the per-stage rules (questionSince, failed,
  // blocked, clarify/spec/handoff) and drops completed or cancelled work itself.
  const workspace = user[tokenWorkspace]
  const includeUnlinked = !workspace || !await namedOutsideToken(user, [null])
  const inScope = (column: 't' | 'p') => workspace
    ? sql`AND (${sql.identifier(column)}."workspaceId"=${workspace}
        OR (${includeUnlinked} AND ${sql.identifier(column)}."workspaceId" IS NULL))`
    : sql.empty()
  const { rows } = await db.execute<{ id: string; issueId: string; stage: string; status: string; runId: string | null }>(
    sql`SELECT t.id, t."issueId", t.stage, t.status, r.id AS "runId"
     FROM factory_tasks t
     LEFT JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
     LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId"
       AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
     WHERE t."userId" = ${user.id} ${inScope('t')} AND t.status NOT IN ('cancelled', 'revoked')`)
  const states = await readFactoryFlowStates(pool, rows.map(row => ({ id: row.id, stage: row.stage, status: row.status })) as never)
  const questions = rows.filter(row => states.get(row.id)?.needsYou)
  const targets = questions.flatMap(row => row.runId ? [row.runId] : [])
  const { rows: runs } = await db.execute<{
    id: string; threadId: string | null; root: string; issueId: string | null
    updatedAt: string | Date; paused: boolean
  }>(sql`SELECT p.id, p."issueId", p."updatedAt", root.id AS root, root."threadId",
      p.status='paused' AND p."pauseReason"='quota_exhausted' AS paused
    FROM ${agentRuns} p
    JOIN LATERAL (
      WITH RECURSIVE up AS (
        SELECT p.id,p.thread_id,p."retryOf",p."continuesRunId",p."issueId",p."workspaceId",p."userId",
          ${sql.raw(ORIGIN('p'))} AS origin
        UNION
        SELECT r.id,r.thread_id,r."retryOf",r."continuesRunId",r."issueId",r."workspaceId",r."userId",
          ${sql.raw(ORIGIN('r'))}
        FROM ${agentRuns} r JOIN up ON ${sql.raw(PARENT('up', 'r'))}
      )
      SELECT min(id::text) FILTER (WHERE NOT EXISTS (SELECT 1 FROM ${agentRuns} parent
        WHERE ${sql.raw(PARENT('up', 'parent'))})) AS id,
        min(thread_id::text) AS "threadId"
      FROM up HAVING count(DISTINCT thread_id)<=1
    ) root ON root.id IS NOT NULL
    WHERE p."userId"=${user.id} ${inScope('p')}
      AND (p.id=ANY(${sql.param(targets)}::uuid[]) OR (p.status='paused' AND p."pauseReason"='quota_exhausted'))
    ORDER BY p."updatedAt" DESC, p.id`)
  const byRun = new Map(runs.map(run => [run.id, run]))
  for (const row of questions) {
    const state = states.get(row.id)
    if (!state?.needsYou) continue
    const threadId = row.runId ? byRun.get(row.runId)?.threadId ?? null : null
    items.push({ kind: 'question', issueId: row.issueId, threadId, createdAt: state.needsYou.since, detail: state.needsYou.kind })
  }
  // Keep the historical quota card link until all paused chains have a binding (#4066).
  const seen = new Set<string>()
  for (const run of runs) {
    if (!run.paused) continue
    const threadId = run.threadId ?? run.root
    if (seen.has(threadId)) continue
    seen.add(threadId)
    items.push({ kind: 'limit', issueId: run.issueId, threadId, createdAt: new Date(run.updatedAt).toISOString(), detail: 'quota_exhausted' })
  }
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
