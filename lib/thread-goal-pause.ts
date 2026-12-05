import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { codexGoalBindingSchema, codexGoalProgressSchema } from '@mikka/protocol/run'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { agentRuns, runGoalProgress } from '@/lib/db/schema'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { runChanged } from '@/lib/live/panels'
import { readRunChain } from '@/lib/run-chain'

export async function requestThreadGoalPause(ownerId: string, workspaceId: string, runId: string, goalId: string) {
  const chain = await readRunChain(pool, ownerId, runId)
  if (!chain || chain.latestRunId !== runId) throw new ActionFailureError('runNotFound')
  const deviceId = await db.transaction(async tx => {
    const [run] = await tx.select({ definition: agentRuns.agentDefinition, deviceId: agentRuns.deviceId, sessionId: agentRuns.sessionId })
      .from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId),
        eq(agentRuns.status, 'running'), isNull(agentRuns.stopRequestedAt), isNull(agentRuns.deletedAt), sql`${agentRuns.leaseExpiresAt} > now()`))
      .limit(1).for('update')
    const goal = codexGoalBindingSchema.safeParse(run?.definition?.codexGoal)
    if (!run?.deviceId || !run.sessionId || run.definition?.harness !== 'codex' || !goal.success || goal.data.runId !== runId || goal.data.id !== goalId)
      throw new ActionFailureError('threadDeliveryUnavailable')
    const [row] = await tx.select({ data: runGoalProgress.data, pauseRequestedAt: runGoalProgress.pauseRequestedAt })
      .from(runGoalProgress).where(eq(runGoalProgress.runId, runId)).limit(1)
    const progress = codexGoalProgressSchema.safeParse(row?.data)
    if (!progress.success || progress.data.sessionId !== run.sessionId || progress.data.goalId !== goalId ||
      (progress.data.status !== 'active' && !(progress.data.status === 'paused' && row?.pauseRequestedAt)))
      throw new ActionFailureError('threadDeliveryUnavailable')
    await tx.update(runGoalProgress).set({ pauseRequestedAt: sql`coalesce(${runGoalProgress.pauseRequestedAt}, now())` })
      .where(eq(runGoalProgress.runId, runId))
    return run.deviceId
  })
  notifyDeviceWork(deviceId)
  await runChanged(pool, runId)
}
