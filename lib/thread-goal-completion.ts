import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { codexGoalProgressSchema, type RunStopReason } from '@mikka/protocol/run'
import type { db } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import type { DeviceCaller } from '@/lib/device-link'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Run = Pick<typeof agentRuns.$inferSelect, 'id' | 'agentDefinition' | 'sessionId'>
export type GoalDeviceClaim = Pick<DeviceCaller, 'tokenId' | 'scopeWorkspaceId' | 'scopeDeviceId'>

export function liveGoalDeviceClaim(claim: GoalDeviceClaim) {
  return and(eq(agentRuns.deviceTokenId, claim.tokenId), isNull(agentRuns.deletedAt),
    sql`${agentRuns.leaseExpiresAt} > clock_timestamp()`,
    ...(claim.scopeDeviceId ? [eq(agentRuns.deviceId, claim.scopeDeviceId)] : []),
    ...(claim.scopeWorkspaceId ? [eq(agentRuns.workspaceId, claim.scopeWorkspaceId)] : []))
}

export async function hasGoalCompletionReceipt(tx: Pick<Transaction, 'execute'>, run: Run, stopReason: RunStopReason) {
  if (stopReason !== 'goal_finished' && stopReason !== 'goal_stopped') return true
  const goal = run.agentDefinition?.codexGoal
  if (run.agentDefinition?.harness !== 'codex' || goal?.runId !== run.id) return false
  const { rows: [latest] } = await tx.execute<{ data: unknown }>(sql`
    SELECT chunk->'data' AS data FROM run_chunks
    WHERE "runId" = ${run.id} AND chunk->>'type' = 'data-codex-goal'
    ORDER BY seq DESC LIMIT 1
  `)
  const receipt = codexGoalProgressSchema.safeParse(latest?.data)
  if (!receipt.success || receipt.data.goalId !== goal.id || receipt.data.sessionId !== run.sessionId) return false
  return stopReason === 'goal_finished'
    ? receipt.data.status === 'complete'
    : receipt.data.status !== 'active' && receipt.data.status !== 'complete'
}
