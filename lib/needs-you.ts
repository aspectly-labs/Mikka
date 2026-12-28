import 'server-only'
import { sql } from 'drizzle-orm'
import { db, pool } from './db'
import { agentRuns } from './db/schema'
import type { FactoryTaskRecord } from './factory/store'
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
  const { rows } = await db.execute<Pick<FactoryTaskRecord, 'id' | 'stage' | 'status'> & { issueId: string | null; threadId: string | null }>(
    sql`SELECT t.id, t."issueId", t.stage, t.status, COALESCE(t."threadId", r.thread_id) AS "threadId"
     FROM factory_tasks t
     LEFT JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
     LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r.kind<>'group_chat' AND r."userId"=t."userId"
       AND r."workspaceId"=t."workspaceId" AND (t."issueId" IS NULL OR r."issueId"=t."issueId")
     WHERE t."userId" = ${user.id} ${inScope('t')} AND t.status NOT IN ('cancelled', 'revoked')`)
  const states = await readFactoryFlowStates(pool, rows)
  for (const row of rows) {
    const need = states.get(row.id)?.needsYou
    if (need) items.push({ kind: 'question', issueId: row.issueId, threadId: row.threadId, createdAt: need.since, detail: need.kind })
  }
  const { rows: paused } = await db.execute<{ threadId: string; issueId: string | null; updatedAt: string | Date }>(
    sql`SELECT DISTINCT ON (p.thread_id) p.thread_id AS "threadId", p."issueId", p."updatedAt"
      FROM ${agentRuns} p
      WHERE p."userId"=${user.id} ${inScope('p')} AND p.thread_id IS NOT NULL AND p.kind<>'group_chat'
        AND p.status='paused' AND p."pauseReason"='quota_exhausted'
      ORDER BY p.thread_id, p."updatedAt" DESC, p.id`)
  for (const { issueId, threadId, updatedAt } of paused) {
    items.push({ kind: 'limit', issueId, threadId, createdAt: new Date(updatedAt).toISOString(), detail: 'quota_exhausted' })
  }
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
