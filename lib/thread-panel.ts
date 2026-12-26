import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { db, pool } from './db'
import { agentRuns, issues } from './db/schema'
import { issueVisibility } from './issue-visibility'
import { readThreadRootRunId } from './threads/read'
import type { RequestWorkspaceUser } from './request-workspace'
import { threadPanelStateSchema, type ThreadPanelState } from './thread-panel-schema'

export { threadPanelStateSchema, type ThreadPanelState }

// Layout belongs to the viewer and the thread's root run. Retries reuse it,
// while independent threads on one task keep distinct tab sets (#2935).
const DEFAULT_STATE: ThreadPanelState = { tabs: [], active: '', open: false }

// A visible task permits personal layout, never access to the owner's replies.
export async function threadPanelAccess(user: RequestWorkspaceUser, issueId: string, runId: string): Promise<string | null> {
  const { predicate } = await issueVisibility(user)
  const [run] = await db.select({ userId: agentRuns.userId }).from(issues)
    .innerJoin(agentRuns, and(eq(agentRuns.issueId, issues.id), eq(agentRuns.workspaceId, issues.workspaceId)))
    .where(and(predicate, eq(agentRuns.id, runId), sql`${agentRuns.issueId}::text = ${issueId}`))
  return run ? readThreadRootRunId(pool, run.userId, runId) : null
}

export async function readThreadPanelState(userId: string, rootRunId: string): Promise<ThreadPanelState> {
  const { rows: [row] } = await pool.query<{ tabs: unknown; active: string; open: boolean }>(
    `SELECT tabs, active, open FROM thread_panel_states WHERE "userId" = $1 AND "runId" = $2`, [userId, rootRunId])
  if (!row) return DEFAULT_STATE
  const parsed = threadPanelStateSchema.safeParse({ tabs: row.tabs, active: row.active, open: row.open })
  return parsed.success ? parsed.data : DEFAULT_STATE
}

export async function writeThreadPanelState(userId: string, rootRunId: string, state: ThreadPanelState): Promise<void> {
  await pool.query(
    `INSERT INTO thread_panel_states ("userId", "runId", tabs, active, open)
     VALUES ($1, $2, $3::jsonb, $4, $5)
     ON CONFLICT ("userId", "runId") DO UPDATE SET tabs = $3::jsonb, active = $4, open = $5, "updatedAt" = now()`,
    [userId, rootRunId, JSON.stringify(state.tabs), state.active, state.open])
}
