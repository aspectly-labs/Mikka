import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { pool } from './db'
import { withPoolTransaction } from './db/pool-transaction'
import { agentRuns, bots, issues, threads } from './db/schema'
import { jsonbText } from './primitives/jsonb-predicates'
import type { FactoryTaskRecord } from './factory/store'
import { activeTaskWorkspaces } from './task-workspace'
import { tokenWorkspace } from './tokens/principal'
import { factorySourceAllowed, readFactoryFlowStates } from './factory/public-flow'
import { issueFactorySubject } from './factory/issue-subject-sql'
import { visibleDirectAttempt } from './tenant-data/thread-bindings'
import { workForemanForTask } from './threads/foreman-directory'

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
  const workspaces = await activeTaskWorkspaces(user, user[tokenWorkspace])
  if (!workspaces.length) return []
  return withPoolTransaction(pool, async tx => {
    // A follow-up replaces the active attempt on the same task. Keep its
    // status, quota and evidence on one snapshot for the entire read.
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    return currentNeedsYou(tx, user.id, workspaces.map(workspace => workspace.id))
  })
}

async function currentNeedsYou(tx: PoolClient, userId: string, workspaceIds: string[]): Promise<NeedsYouItem[]> {
  const db = drizzle(tx)
  const items: NeedsYouItem[] = []
  // Every factory task that can still call the person back — including
  // clarification and specification-review tasks waiting before a candidate.
  // readFactoryFlowStates owns the per-stage rules (questionSince, failed,
  // blocked, clarify/spec/handoff) and drops completed or cancelled work itself.
  const directVisible = visibleDirectAttempt(userId, sql`th.workspace_id`, {
    id: sql`t.id`, threadId: sql`t."threadId"`, attemptId: sql`t."attemptId"`,
  })
  // A paused run need not have a current Factory task. Apply the same
  // live issue and Bot visibility checks to the run itself in that case.
  const visibleSubject = (source: 't' | 'p') => {
    const row = sql.raw(source)
    return sql`(${row}."issueId" IS NULL OR EXISTS (
      SELECT 1 FROM ${issues} i WHERE i.id=${row}."issueId" AND i."workspaceId"=${row}."workspaceId"
        AND i."ownershipState"='bound' AND i.status NOT IN ('done','canceled','duplicate')
        AND ${jsonbText(sql`coalesce(i.content->'attrs'->'mikka', i.content->'attrs'->'orvilo')`, 'deletedAt')} IS NULL
        AND mikka_resource_acl_allowed('account', ${row}."userId", i."workspaceId", 'task', i.id, 'canReadContent')))
      AND (${row}."botId" IS NULL OR EXISTS (
        SELECT 1 FROM ${bots} b WHERE b.id=${row}."botId" AND b."ownerId"=${row}."userId"
          AND b."workspaceId"=${row}."workspaceId" AND b."archivedAt" IS NULL))`
  }
  // A private clarification belongs to the thread. Its linked issue can
  // already be complete and must not provide another card for the same turn.
  const { rows } = await db.execute<Pick<FactoryTaskRecord, 'id' | 'stage' | 'status'> & { issueId: string | null; threadId: string | null }>(
    sql`SELECT t.id, coalesce(t."issueId",fm.issue_id) AS "issueId", t.stage, t.status, th.id AS "threadId"
     FROM factory_tasks t
     ${sql.raw(issueFactorySubject)}
     ${sql.raw(workForemanForTask)}
     LEFT JOIN ${threads} th ON th.id=coalesce(t."threadId",CASE WHEN subject."attemptId" IS NOT NULL THEN subject.thread_id END)
       AND th.workspace_id=t."workspaceId" AND th.owner_id=t."userId" AND th.kind='work'
       AND th.issue_id IS NOT DISTINCT FROM coalesce(t."issueId",fm.issue_id) AND th.bot_id IS NOT DISTINCT FROM t."botId" AND th.archived_at IS NULL
     WHERE t."userId"=${userId} AND t."workspaceId"=ANY(${sql.param(workspaceIds)}::uuid[]) AND t.status NOT IN ('cancelled', 'revoked')
       AND CASE WHEN fm.id IS NOT NULL THEN fm.task_id=t.id AND fm.hidden_at IS NULL
         ELSE t.reason IS DISTINCT FROM 'foreman' AND ${sql.raw(factorySourceAllowed)} END
       AND (t."issueId" IS NOT NULL OR (th.id IS NOT NULL AND (t.reason IS DISTINCT FROM 'direct_turn' OR ${directVisible})))
       AND ${visibleSubject('t')}`)
  const { rows: paused } = await db.execute<{ runId: string; threadId: string; issueId: string | null; updatedAt: string | Date; directTaskId: string | null }>(
    sql`SELECT DISTINCT ON (p.thread_id) p.id AS "runId", p.thread_id AS "threadId", p."issueId", p."updatedAt", t.id AS "directTaskId"
      FROM ${agentRuns} p JOIN ${threads} th ON th.id=p.thread_id
        AND th.workspace_id=p."workspaceId" AND th.owner_id=p."userId" AND th.kind='work'
        AND th.issue_id IS NOT DISTINCT FROM p."issueId" AND th.bot_id IS NOT DISTINCT FROM p."botId" AND th.archived_at IS NULL
      LEFT JOIN factory_tasks t ON p."issueId" IS NULL AND t."threadId"=th.id AND t."issueId" IS NULL
        AND t."userId"=p."userId" AND t."workspaceId"=p."workspaceId" AND t.reason='direct_turn'
      WHERE p."deletedAt" IS NULL AND p."userId"=${userId} AND p."workspaceId"=ANY(${sql.param(workspaceIds)}::uuid[])
        AND p.thread_id IS NOT NULL AND p.kind<>'group_chat'
        AND p.status='paused' AND p."pauseReason"='quota_exhausted' AND ${visibleSubject('p')}
        AND (t.id IS NULL OR (${sql.raw(factorySourceAllowed)} AND t.status NOT IN ('cancelled', 'revoked') AND ${directVisible}
          AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a.id=t."attemptId" AND a."taskId"=t.id AND a."runId"=p.id)))
      ORDER BY p.thread_id, p."updatedAt" DESC, p.id`)
  // A direct turn paused on quota has one action. Issue questions can be
  // independent of a paused run and keep their own cards.
  const limited = new Set(paused.map(row => row.directTaskId))
  const limitedRuns = new Set(paused.map(row => row.runId))
  const questions = rows.filter(row => !limited.has(row.id))
  const states = await readFactoryFlowStates(tx, questions)
  for (const row of questions) {
    const need = states.get(row.id)?.needsYou
    if (!need || (need.runId && limitedRuns.has(need.runId))) continue
    items.push({ kind: 'question', issueId: row.issueId, threadId: row.threadId, createdAt: need.since, detail: need.kind })
  }
  for (const { issueId, threadId, updatedAt } of paused) {
    items.push({ kind: 'limit', issueId, threadId, createdAt: new Date(updatedAt).toISOString(), detail: 'quota_exhausted' })
  }
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
