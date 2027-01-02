import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { isTerminalRunState, TERMINAL_RUN_STATES } from '@mikka/protocol/run-state'
import { agentRuns, bots } from '@/lib/db/schema'

const dialect = new PgDialect()

type CompletionEvent = {
  id: string; userId: string; botId: string | null; kind: string
  runId: string | null; issueId: string | null; createdAt: Date
  payload: Record<string, unknown>
  /** Supplied by the existing visibleRuns gate, never by event prose. */
  observedRun?: { id: string; status: string; finishedAt: Date | string | null } | null
}

/** Return the result of this Bot's own dispatched request. This is delivery,
 * not a semantic judgment, approval, publication receipt or billing fallback.
 * Unrelated/hidden runs and agent-authored messages still require triage. */
export async function deliverRunCompletion(
  pool: Pick<Pool, 'query'>, event: CompletionEvent, scope: { userId: string; botId: string },
  workspacePool: Pick<Pool, 'connect'>,
): Promise<boolean> {
  const run = event.observedRun
  if (event.kind !== 'run_finished' || event.userId !== scope.userId || event.botId !== scope.botId ||
    !run || run.id !== event.runId || !isTerminalRunState(run.status) || !run.finishedAt) return false
  const botQuery = dialect.sqlToQuery(sql`SELECT "workspaceId" FROM ${bots} WHERE id=${scope.botId} AND "ownerId"=${scope.userId}`)
  const bot = (await pool.query<{ workspaceId: string }>(botQuery.sql, botQuery.params)).rows[0]
  if (!bot) return false
  // Workspace membership lives in its own database. Hold its ordinary row
  // lock only across the application CAS; no provider I/O occurs here.
  const membership = await workspacePool.connect()
  try {
    await membership.query('BEGIN')
    const allowed = await membership.query(`SELECT 1 FROM mikka_workspace_members
      WHERE "workspaceId"=$1 AND "userId"=$2 AND status='active' FOR SHARE`, [bot.workspaceId, scope.userId])
    if (!allowed.rowCount) { await membership.query('COMMIT'); return false }
    const updateQuery = dialect.sqlToQuery(sql`UPDATE coordinator_events e SET tier='result',
    "triageDecision"=jsonb_build_object('version',1,'method','run_completion_delivery',
      'eventId',e.id,'eventKind',e.kind,'runId',r.id,'runStatus',r.status,'finishedAt',r."finishedAt")
    FROM ${agentRuns} r JOIN ${bots} b ON b.id=r."botId" AND b."ownerId"=r."userId"
    WHERE e.id=${event.id} AND e."userId"=${scope.userId} AND e."botId"=${scope.botId}::uuid AND e.kind='run_finished'
      AND e."runId"=${event.runId}::uuid AND e."issueId" IS NOT DISTINCT FROM ${event.issueId}::uuid
      AND e.payload=${JSON.stringify(event.payload)}::jsonb AND date_trunc('milliseconds',e."createdAt")=${event.createdAt}
      AND e."deliveredAt" IS NULL AND e.tier IS NULL
      AND r.id=e."runId" AND r."userId"=e."userId" AND r."botId"=e."botId"
      AND r."issueId" IS NOT DISTINCT FROM e."issueId"
      AND r.status=ANY(${sql.param(TERMINAL_RUN_STATES)}::text[]) AND r."finishedAt" IS NOT NULL
      AND r.status=${run.status} AND date_trunc('milliseconds',r."finishedAt")=${run.finishedAt}
      AND e.payload->>'status'=r.status AND e.payload->>'stopReason'=r."stopReason"
      AND b."workspaceId"=${bot.workspaceId}::uuid
    RETURNING e.id`)
    const result = await pool.query(updateQuery.sql, updateQuery.params)
    await membership.query('COMMIT')
    return result.rowCount === 1
  } catch (error) {
    await membership.query('ROLLBACK')
    throw error
  } finally { membership.release() }
}
