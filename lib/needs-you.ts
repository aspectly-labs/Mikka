import 'server-only'
import { pool } from './db'
import { namedOutsideToken } from './tokens/scope'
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

interface NeedsYouUser { id: string }

export async function listNeedsYou(user: NeedsYouUser): Promise<NeedsYouItem[]> {
  const items: NeedsYouItem[] = []
  // Every factory task that can still call the person back — including
  // clarification and specification-review tasks waiting before a candidate.
  // readFactoryFlowStates owns the per-stage rules (questionSince, failed,
  // blocked, clarify/spec/handoff) and drops completed or cancelled work itself.
  const { rows } = await pool.query<{ id: string; issueId: string; workspaceId: string | null; stage: string; status: string; runId: string | null }>(
    `SELECT t.id, t."issueId", t."workspaceId", t.stage, t.status, r.id AS "runId"
     FROM factory_tasks t
     LEFT JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
     LEFT JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId"
       AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
     WHERE t."userId" = $1 AND t.status NOT IN ('cancelled', 'revoked')`, [user.id])
  const states = await readFactoryFlowStates(pool, rows.map(row => ({ id: row.id, stage: row.stage, status: row.status })) as never)
  const questions = rows.filter(row => states.get(row.id)?.needsYou)
  const targets = questions.flatMap(row => row.runId ? [row.runId] : [])
  const { rows: runs } = await pool.query<{
    id: string; threadId: string | null; root: string; issueId: string | null
    workspaceId: string | null; updatedAt: Date; paused: boolean
  }>(
    `SELECT p.id, p."issueId", p."workspaceId", p."updatedAt", root.id AS root, root."threadId",
      p.status='paused' AND p."pauseReason"='quota_exhausted' AS paused
    FROM agent_runs p
    JOIN LATERAL (
      WITH RECURSIVE up AS (
        SELECT * FROM (SELECT r.id,r.thread_id,r."retryOf",r."continuesRunId",r."issueId",r."workspaceId",r."userId",
          CASE WHEN r."questionContinuation"->>'originRunId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
            THEN (r."questionContinuation"->>'originRunId')::uuid END AS origin
          FROM agent_runs r WHERE r.id=p.id) seed
        UNION
        SELECT r.id,r.thread_id,r."retryOf",r."continuesRunId",r."issueId",r."workspaceId",r."userId",
          CASE WHEN r."questionContinuation"->>'originRunId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
            THEN (r."questionContinuation"->>'originRunId')::uuid END
          FROM agent_runs r JOIN up ON (up."retryOf"=r.id OR up."continuesRunId"=r.id OR up.origin=r.id)
            AND r."userId"=up."userId" AND r."issueId" IS NOT DISTINCT FROM up."issueId"
            AND r."workspaceId"=up."workspaceId")
      SELECT min(id::text) FILTER (WHERE NOT EXISTS (SELECT 1 FROM agent_runs parent
        WHERE parent.id IN (up.origin,up."retryOf",up."continuesRunId") AND parent."userId"=up."userId"
          AND parent."issueId" IS NOT DISTINCT FROM up."issueId" AND parent."workspaceId"=up."workspaceId")) AS id,
        min(thread_id::text) AS "threadId"
      FROM up HAVING count(DISTINCT thread_id)<=1
    ) root ON root.id IS NOT NULL
    WHERE p."userId"=$1 AND (p.id=ANY($2::uuid[]) OR (p.status='paused' AND p."pauseReason"='quota_exhausted'))
    ORDER BY p."updatedAt" DESC, p.id`, [user.id, targets])
  const byRun = new Map(runs.map(run => [run.id, run]))
  for (const row of questions) {
    const state = states.get(row.id)
    if (!state?.needsYou || await namedOutsideToken(user, [row.workspaceId])) continue
    const threadId = row.runId ? byRun.get(row.runId)?.threadId ?? null : null
    items.push({ kind: 'question', issueId: row.issueId, threadId, createdAt: state.needsYou.since, detail: state.needsYou.kind })
  }
  // Keep the historical quota card link until all paused chains have a binding (#4066).
  const seen = new Set<string>()
  for (const run of runs) {
    if (!run.paused || await namedOutsideToken(user, [run.workspaceId])) continue
    const threadId = run.threadId ?? run.root
    if (seen.has(threadId)) continue
    seen.add(threadId)
    items.push({ kind: 'limit', issueId: run.issueId, threadId, createdAt: run.updatedAt.toISOString(), detail: 'quota_exhausted' })
  }
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
