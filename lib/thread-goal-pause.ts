import 'server-only'
import { and, eq, exists, isNull, sql } from 'drizzle-orm'
import { codexGoalBindingSchema, codexGoalProgressSchema } from '@mikka/protocol/run'
import { ActionFailureError } from '@/lib/action-error'
import { pool } from '@/lib/db'
import { agentRuns, runGoalProgress } from '@/lib/db/schema'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { runChanged } from '@/lib/live/panels'
import { readRunChain } from '@/lib/run-chain'
import { threadGoalIssueScope, withThreadGoalWorkspace } from '@/lib/thread-goal-scope'
import type { IssueReader } from '@/lib/issue-visibility'

export async function requestThreadGoalPause(reader: IssueReader, workspaceId: string, issueId: string | null, runId: string, goalId: string) {
  const ownerId = typeof reader === 'string' ? reader : reader.id
  const deviceId = await withThreadGoalWorkspace(reader, workspaceId, issueId, async (_workspace, tx) => {
    const chain = await readRunChain(pool, ownerId, runId)
    if (!chain || chain.latestRunId !== runId) throw new ActionFailureError('runNotFound')
    const [run] = await tx.select({ definition: agentRuns.agentDefinition, deviceId: agentRuns.deviceId, sessionId: agentRuns.sessionId,
      status: agentRuns.status, stopReason: agentRuns.stopReason, stopRequestedAt: agentRuns.stopRequestedAt })
      .from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId), threadGoalIssueScope(issueId),
        isNull(agentRuns.deletedAt)))
      .limit(1).for('update')
    const goal = codexGoalBindingSchema.safeParse(run?.definition?.codexGoal)
    if (!run?.deviceId || !run.sessionId || run.definition?.harness !== 'codex' || !goal.success || goal.data.runId !== runId || goal.data.id !== goalId)
      throw new ActionFailureError('threadDeliveryUnavailable')
    const [row] = await tx.select({ data: runGoalProgress.data, pauseRequestedAt: runGoalProgress.pauseRequestedAt })
      .from(runGoalProgress).where(eq(runGoalProgress.runId, runId)).limit(1)
    const progress = codexGoalProgressSchema.safeParse(row?.data)
    if (!progress.success || progress.data.sessionId !== run.sessionId || progress.data.goalId !== goalId)
      throw new ActionFailureError('threadDeliveryUnavailable')
    const requestedPause = progress.data.status === 'paused' && Boolean(row?.pauseRequestedAt)
    if (requestedPause && run.status === 'stopped' && run.stopReason === 'goal_stopped') return null
    if (run.status !== 'running' || run.stopRequestedAt || (progress.data.status !== 'active' && !requestedPause))
      throw new ActionFailureError('threadDeliveryUnavailable')
    const liveLease = tx.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.id, runId),
      sql`${agentRuns.leaseExpiresAt} > clock_timestamp()`))
    const [intent] = await tx.update(runGoalProgress).set({ pauseRequestedAt: sql`coalesce(${runGoalProgress.pauseRequestedAt}, clock_timestamp())` })
      .where(and(eq(runGoalProgress.runId, runId), exists(liveLease))).returning({ runId: runGoalProgress.runId })
    if (!intent) throw new ActionFailureError('threadDeliveryUnavailable')
    return run.deviceId
  })
  if (deviceId) {
    notifyDeviceWork(deviceId)
    await runChanged(pool, runId)
  }
}
