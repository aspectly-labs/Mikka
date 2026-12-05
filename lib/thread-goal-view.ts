import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { alias } from 'drizzle-orm/pg-core'
import type { Pool } from 'pg'
import { codexGoalBindingSchema, codexGoalProgressSchema, type CodexGoal } from '@mikka/protocol/run'
import { isDeviceOnline } from '@mikka/protocol/device'
import { agentRuns, runGoalProgress } from '@/lib/db/schema'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { db } from '@/lib/db'
import { acceptsCodexGoal, readGoalDevice } from '@/lib/thread-goal-device'

export type ThreadGoalView = CodexGoal & {
  runId: string
  status: 'starting' | 'active' | 'pausing' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete' | 'stopped'
  usage: { tokensUsed: number; timeUsedSeconds: number } | null
}

export async function readThreadGoalActions({ ownerId, workspaceId, issueId, rootRunId, latestRunId, goal }: {
  ownerId: string; workspaceId: string; issueId: string; rootRunId: string; latestRunId: string; goal: ThreadGoalView | null
}) {
  const resume = goal?.runId === latestRunId && goal.status === 'paused' && goal.usage !== null &&
    (goal.tokenBudget === null || goal.usage.tokensUsed < goal.tokenBudget)
  if (goal && !resume) return null
  const root = alias(agentRuns, 'goal_thread_root')
  const [run] = await db.select({ deviceId: agentRuns.deviceId, repoId: agentRuns.deviceRepoId, sessionId: agentRuns.sessionId,
    kind: agentRuns.kind, status: agentRuns.status, relation: agentRuns.threadRelation,
    definition: agentRuns.agentDefinition, question: agentRuns.questionContinuation })
    .from(agentRuns).innerJoin(root, and(eq(root.id, rootRunId), eq(root.userId, ownerId), eq(root.workspaceId, workspaceId),
      eq(root.issueId, issueId), isNull(root.deletedAt), isNull(root.threadReplacedBy), eq(root.codexPlanEnabled, false)))
    .where(and(eq(agentRuns.id, latestRunId), eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId),
      eq(agentRuns.issueId, issueId), isNull(agentRuns.deletedAt), isNull(agentRuns.threadReplacedBy))).limit(1)
  if (!run?.deviceId || !run.repoId || !run.sessionId || !run.definition || run.definition.readOnly ||
    !run.definition.model || run.definition.subscription || run.question?.requireSessionResume || run.relation === 'side' ||
    (run.kind !== 'implement' && run.kind !== 'fix') ||
    UNFINISHED_RUN_STATUSES.some(status => status === run.status)) return null
  if (run.definition.harness === 'claude_code') {
    const device = await readGoalDevice(ownerId, run.deviceId)
    return device && isDeviceOnline(device) && device.harnesses.some(harness => harness.harness === 'claude_code' && harness.installed)
      ? { start: false, resume: false, claude: true as const } : null
  }
  if (run.definition.harness !== 'codex') return null
  if (Boolean(run.definition.codexGoal && !run.definition.codexGoalClearedAt) !== resume) return null
  if (!acceptsCodexGoal(await readGoalDevice(ownerId, run.deviceId), resume)) return null
  return { start: !resume, resume }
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
