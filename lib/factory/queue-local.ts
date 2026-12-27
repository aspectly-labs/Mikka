import 'server-only'
import { and, eq, isNull } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { codexGoalBindingSchema, codexGoalIntentSchema, codexGoalProgressSchema, type CodexGoalIntent } from '@mikka/protocol/run'
import { pool } from '@/lib/db'
import { agentRuns, coordinatorEvents, runGoalProgress } from '@/lib/db/schema'
import { queueFactoryRun, type queueRun, type RunDispatchOrigin } from '@/lib/agent-runs'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { ActionFailureError } from '@/lib/action-error'
import { queueFactoryTask } from './task-dispatch'
import { continuedRunPolicyCeiling } from '@/lib/computer/run-model'
import { requestedRunSettings, withRequestedEffort } from '@/lib/task-run-settings'

export async function queueTaskRun(userId: string, input: Parameters<typeof queueRun>[1] & { needsSpec?: boolean; followUpControl?: import('@mikka/protocol/device').RunAssignment['followUpControl']; codexGoal?: CodexGoalIntent }, botId: string | null = null,
  execution?: Parameters<typeof queueRun>[3], sourceEventId?: string, dispatch: RunDispatchOrigin = {}) {
  // Entry provenance never enters the selection digest: a retry from another
  // entry is the same work, not a conflict. Production callers pass `origin`;
  // lib/run-origin-writes.test.ts enumerates them so a new caller cannot rely
  // on this default.
  const source = dispatch.source ?? null
  const origin = dispatch.origin ?? 'web'
  if (await (await import('@/lib/code-review/request-authority')).requestedCodeReviewReadOnly(userId, sourceEventId)) input = { ...input, readOnly: true }
  input = { ...input, policyCeiling: await continuedRunPolicyCeiling(pool, userId, input.issueId, input.threadRunId, input.policyCeiling) }
  // A new thread takes the effort its request asked for (an automation's), when its model takes one.
  if (input.modelDispatch && sourceEventId && !input.threadRunId && typeof input.model === 'string')
    input = { ...input, modelDispatch: withRequestedEffort(input.modelDispatch, await requestedRunSettings(pool, userId, sourceEventId), input.model) }
  const { rows: [agent] } = await pool.query('SELECT "deviceId" FROM agents WHERE id=$1 AND "userId"=$2', [input.agentId, userId])
  if (!agent?.deviceId) throw new ActionFailureError('agentNoDevice')
  const repo = await ensureDeviceRepository(userId, agent.deviceId, input.repo)
  const previous = input.threadRunId ? (await pool.query(`SELECT t."botId",t.status FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2 ORDER BY a.position DESC LIMIT 1`, [input.threadRunId, userId])).rows[0] : undefined
  if (previous && !['cancelled','revoked'].includes(previous.status)) botId = previous.botId
  return queueFactoryTask(pool, userId, {
    issueId: input.issueId, botId, agentId: input.agentId, deviceRepoId: repo.id, note: input.note,
    ownerRequested: Boolean(sourceEventId) && source !== 'mcp',
    key: input.requestKey, sourceEventId, previousRunId: input.threadRunId, needsSpec: input.needsSpec,
    selection: [input.model, input.apiKeyId, input.subscriptionBindingId, input.pinnedDeviceId, Boolean(input.readOnly), execution?.id, source, ...(input.modelDispatch ? [{ modelDispatch: input.modelDispatch }] : []), ...(input.agentProfile ? [{ agentProfile: input.agentProfile }] : []), ...(input.policyCeiling ? [{ policyCeiling: input.policyCeiling }] : []), ...(input.followUpControl ? [{ followUpControl: input.followUpControl }] : []), ...(input.codexGoal ? [{ codexGoal: input.codexGoal }] : [])],
    queue: async (tx, owner, request, scopeBot, context) => {
      const result = await queueFactoryRun(tx, owner, request, scopeBot, context, undefined, { threadRunId: input.threadRunId, model: input.model, apiKeyId: input.apiKeyId,
        subscriptionBindingId: input.subscriptionBindingId, modelDispatch: input.modelDispatch, agentProfile: input.agentProfile, policyCeiling: input.policyCeiling, pinnedDeviceId: input.pinnedDeviceId, readOnly: context.stage === 'spec' || Boolean(input.readOnly) || Boolean(context.readOnly), execution, origin, originRef: dispatch.originRef ?? null })
      if (input.codexGoal) {
        const { resume, ...goal } = codexGoalIntentSchema.parse(input.codexGoal)
        if (context.stage !== 'execute' || !input.threadRunId || !input.pinnedDeviceId || !sourceEventId ||
          sourceEventId !== context.sourceEventId || origin !== 'web' || source !== null || input.followUpControl)
          throw new ActionFailureError('threadCannotContinue')
        const executor = drizzle(tx)
        const [event] = await executor.select({ payload: coordinatorEvents.payload }).from(coordinatorEvents)
          .where(and(eq(coordinatorEvents.id, sourceEventId), eq(coordinatorEvents.userId, owner),
            eq(coordinatorEvents.issueId, input.issueId), eq(coordinatorEvents.kind, 'user_message'))).limit(1)
        const intent = event?.payload.threadSubmission
        const receipt = intent && typeof intent === 'object' && 'codexGoal' in intent ? intent.codexGoal : null
        const recorded = codexGoalIntentSchema.safeParse(receipt && typeof receipt === 'object'
          ? { ...receipt, objective: event?.payload.text } : receipt)
        if (!recorded.success || recorded.data.id !== goal.id || recorded.data.objective !== goal.objective ||
          recorded.data.tokenBudget !== goal.tokenBudget || recorded.data.resume !== resume || event?.payload.previousRunId !== input.threadRunId)
          throw new ActionFailureError('submissionConflict')
        // queueFactoryTask links the predecessor after this callback, before its transaction commits.
        const target = and(eq(agentRuns.id, result.runId), eq(agentRuns.userId, owner), eq(agentRuns.issueId, input.issueId),
          eq(agentRuns.deviceId, input.pinnedDeviceId), eq(agentRuns.status, 'queued'))
        const [run] = await executor.select().from(agentRuns).where(target).limit(1)
        if (!run?.agentDefinition || run.agentDefinition.harness !== 'codex' || run.agentDefinition.readOnly ||
          run.agentDefinition.subscription || (run.kind !== 'implement' && run.kind !== 'fix'))
          throw new ActionFailureError('threadCannotContinue')
        const priorUsage = resume && run.workspaceId ? await readPausedGoalUsage(executor, {
          owner, workspaceId: run.workspaceId, issueId: input.issueId, deviceId: input.pinnedDeviceId, previousRunId: input.threadRunId, goal,
        }) : undefined
        if (resume && !priorUsage) throw new ActionFailureError('threadDeliveryUnavailable')
        await executor.update(agentRuns).set({ agentDefinition: { ...run.agentDefinition, codexGoal: { ...goal, runId: run.id, ...(priorUsage ? { priorUsage } : {}) } } }).where(target)
      }
      if (source) await tx.query('UPDATE agent_runs SET source=$2 WHERE id=$1', [result.runId, source])
      if (input.followUpControl) {
        await tx.query(
          `UPDATE agent_runs SET "agentDefinition" = jsonb_set(coalesce("agentDefinition", '{}'::jsonb), '{followUpControl}', $2::jsonb, true) WHERE id=$1`,
          [result.runId, JSON.stringify(input.followUpControl)],
        )
      }
      return result
    },
  })
}

async function readPausedGoalUsage(executor: NodePgDatabase, input: {
  owner: string; workspaceId: string; issueId: string; deviceId: string; previousRunId: string; goal: Omit<CodexGoalIntent, 'resume'>
}) {
  const [prior] = await executor.select({ definition: agentRuns.agentDefinition, sessionId: agentRuns.sessionId })
    .from(agentRuns).where(and(eq(agentRuns.id, input.previousRunId), eq(agentRuns.userId, input.owner),
      eq(agentRuns.workspaceId, input.workspaceId), eq(agentRuns.issueId, input.issueId), eq(agentRuns.deviceId, input.deviceId),
      eq(agentRuns.status, 'stopped'), eq(agentRuns.stopReason, 'goal_stopped'), isNull(agentRuns.deletedAt))).for('update')
  const binding = codexGoalBindingSchema.safeParse(prior?.definition?.codexGoal)
  if (!prior?.sessionId || prior.definition?.harness !== 'codex' || prior.definition.codexGoalClearedAt || !binding.success || binding.data.runId !== input.previousRunId ||
    binding.data.id !== input.goal.id || binding.data.objective !== input.goal.objective || binding.data.tokenBudget !== input.goal.tokenBudget) return
  const [receipt] = await executor.select({ data: runGoalProgress.data }).from(runGoalProgress).where(eq(runGoalProgress.runId, input.previousRunId))
  const progress = codexGoalProgressSchema.safeParse(receipt?.data)
  if (!progress.success || progress.data.status !== 'paused' || progress.data.sessionId !== prior.sessionId || progress.data.goalId !== input.goal.id ||
    (input.goal.tokenBudget !== null && progress.data.tokensUsed >= input.goal.tokenBudget)) return
  return { tokensUsed: progress.data.tokensUsed, timeUsedSeconds: progress.data.timeUsedSeconds }
}
