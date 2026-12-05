import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { codexGoalBindingSchema, codexGoalProgressSchema, type CodexGoal } from '@mikka/protocol/run'
import { agentRuns, runGoalProgress } from '@/lib/db/schema'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'

export type ThreadGoalView = CodexGoal & {
  runId: string
  status: 'starting' | 'active' | 'pausing' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete' | 'stopped'
  usage: { tokensUsed: number; timeUsedSeconds: number } | null
}

export async function readThreadGoal(database: Pool, ownerId: string, workspaceId: string, runIds: readonly string[]): Promise<ThreadGoalView | null> {
  if (!runIds.length) return null
  const { rows: [run] } = await drizzle(database).execute<{
    id: string; binding: unknown; progress: unknown; status: string; stopReason: string | null; sessionId: string | null; pauseRequestedAt: Date | null; clearedAt: string | null
  }>(sql`
    SELECT r.id, r."agentDefinition"->'codexGoal' AS binding, r."agentDefinition"->>'codexGoalClearedAt' AS "clearedAt",
      r.status, r."stopReason", r."sessionId", p.data AS progress, p.pause_requested_at AS "pauseRequestedAt"
    FROM ${agentRuns} r LEFT JOIN ${runGoalProgress} p ON p.run_id=r.id
    WHERE r.id=ANY(${sql.param(runIds)}::uuid[]) AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND r."deletedAt" IS NULL
      AND r."agentDefinition"->>'harness'='codex' AND r."agentDefinition"->'codexGoal' IS NOT NULL
    ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
  `)
  if (!run || run.clearedAt) return null
  const binding = codexGoalBindingSchema.safeParse(run.binding)
  if (!binding.success || binding.data.runId !== run.id) return null
  const goal = binding.data
  const snapshot = codexGoalProgressSchema.safeParse(run.progress)
  const progress = snapshot.success && snapshot.data.goalId === goal.id && snapshot.data.sessionId === run.sessionId ? snapshot.data : null
  const ongoing = UNFINISHED_RUN_STATUSES.some(status => status === run.status)
  let status: ThreadGoalView['status'] = 'stopped'
  if (ongoing) status = run.pauseRequestedAt ? 'pausing' : progress ? 'active' : 'starting'
  else if (run.stopReason === 'goal_finished' && run.status === 'succeeded' && progress?.status === 'complete') status = 'complete'
  else if (run.stopReason === 'goal_stopped' && progress && progress.status !== 'active' && progress.status !== 'complete') status = progress.status
  return { id: goal.id, objective: goal.objective, tokenBudget: goal.tokenBudget, runId: goal.runId, status,
    usage: progress ? { tokensUsed: progress.tokensUsed, timeUsedSeconds: progress.timeUsedSeconds } : goal.priorUsage ?? null }
}
