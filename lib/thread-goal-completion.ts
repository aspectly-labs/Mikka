import 'server-only'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { RunStopReason } from '@mikka/protocol/run'
import type { db } from '@/lib/db'
import type { agentRuns } from '@/lib/db/schema'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Run = Pick<typeof agentRuns.$inferSelect, 'id' | 'agentDefinition'>

const goalReceipt = z.object({
  goalId: z.uuid(),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
})

export async function hasGoalCompletionReceipt(tx: Pick<Transaction, 'execute'>, run: Run, stopReason: RunStopReason) {
  if (stopReason !== 'goal_finished' && stopReason !== 'goal_stopped') return true
  const goal = run.agentDefinition?.codexGoal
  if (run.agentDefinition?.harness !== 'codex' || goal?.runId !== run.id) return false
  const { rows: [latest] } = await tx.execute<{ data: unknown }>(sql`
    SELECT chunk->'data' AS data FROM run_chunks
    WHERE "runId" = ${run.id} AND chunk->>'type' = 'data-codex-goal'
    ORDER BY seq DESC LIMIT 1
  `)
  const receipt = goalReceipt.safeParse(latest?.data)
  if (!receipt.success || receipt.data.goalId !== goal.id) return false
  return stopReason === 'goal_finished'
    ? receipt.data.status === 'complete'
    : receipt.data.status !== 'active' && receipt.data.status !== 'complete'
}
