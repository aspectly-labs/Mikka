import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { codexGoalBindingSchema } from '@mikka/protocol/run'
import { ActionFailureError } from '@/lib/action-error'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import type { IssueReader } from '@/lib/issue-visibility'
import { threadChanged } from '@/lib/live/panels'
import { readRunChain } from '@/lib/run-chain'
import { withTaskDispatchLock } from '@/lib/task-dispatch-lock'
import { threadGoalIssueScope, withThreadGoalWorkspace } from '@/lib/thread-goal-scope'
import { readThreadGoal } from '@/lib/thread-goal-view'

export async function clearThreadGoal(reader: IssueReader, workspaceId: string, issueId: string | null, runId: string, goalId: string) {
  const ownerId = typeof reader === 'string' ? reader : reader.id
  const lockScope = issueId ?? (await readRunChain(pool, ownerId, runId))?.rootRunId ?? runId
  await withTaskDispatchLock(ownerId, lockScope, async () => {
    const chain = await withThreadGoalWorkspace(reader, workspaceId, issueId, async (_workspace, tx) => {
      const chain = await readRunChain(pool, ownerId, runId)
      if (!chain || !chain.attempts.some(attempt => attempt.runId === runId)) throw new ActionFailureError('runNotFound')
      const current = await readThreadGoal(pool, ownerId, workspaceId, chain.attempts.map(attempt => attempt.runId))
      const target = and(eq(agentRuns.id, runId), eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId),
        threadGoalIssueScope(issueId), isNull(agentRuns.deletedAt))
      const [run] = await tx.select({ definition: agentRuns.agentDefinition, status: agentRuns.status })
        .from(agentRuns).where(target).limit(1).for('update')
      const goal = codexGoalBindingSchema.safeParse(run?.definition?.codexGoal)
      if (run?.definition?.harness !== 'codex' || !goal.success || goal.data.id !== goalId || goal.data.runId !== runId)
        throw new ActionFailureError('threadDeliveryUnavailable')
      if (run.definition.codexGoalClearedAt) return chain
      if (UNFINISHED_RUN_STATUSES.some(status => status === run.status)) throw new ActionFailureError('threadDeliveryUnavailable')
      if (current?.runId !== runId) throw new ActionFailureError('threadDeliveryUnavailable')
      await tx.update(agentRuns).set({ agentDefinition: { ...run.definition, codexGoalClearedAt: new Date().toISOString() } }).where(target)
      return chain
    })
    await threadChanged(pool, chain.rootRunId)
    if (chain.latestRunId !== chain.rootRunId) await threadChanged(pool, chain.latestRunId)
  })
  return { cleared: true as const }
}
