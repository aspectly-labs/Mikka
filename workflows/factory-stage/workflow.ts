import { handoffStage, finishQuestionWakeStep, questionWakeStillOwns } from './steps'
import { getWorkflowMetadata } from 'workflow'
import { wakeTokens } from '@/lib/workflow-wake-tokens'
import { workflowWakes } from '../wake'
import { maintainUntilCap, THREAD_MACHINE_LIFETIME_MS } from '../thread-machine/lifecycle'
import { MAINTENANCE_FALLBACK_MS } from '../thread-machine/steps'
import type { QuestionWake } from '@/lib/factory/questions/wake'

export async function factoryCloudStageHandoff(actor: { userId: string; workspaceId: string }, previousRunId: string | null, runId: string, providerContinuation = false, questionWake?: QuestionWake) {
  'use workflow'
  const workflowRunId = questionWake ? getWorkflowMetadata().workflowRunId : undefined
  const until = workflowWakes(wakeTokens.threadMachine(runId))
  const capAt = Date.now() + THREAD_MACHINE_LIFETIME_MS
  let resumeBy: number | undefined
  let retryAt = 0
  try {
    for (;;) {
      const now = Date.now()
      if (resumeBy !== undefined && now >= resumeBy) return
      const window = resumeBy === undefined ? undefined : { before: resumeBy, retryAt: retryAt > now ? retryAt : undefined }
      const handoff = await handoffStage(actor, previousRunId, runId, providerContinuation, questionWake, workflowRunId, window)
      if (!handoff) return
      if (handoff === true) break
      if ('restoreUntil' in handoff) {
        const first = resumeBy === undefined
        resumeBy = Math.min(resumeBy ?? capAt, handoff.restoreUntil ?? capAt)
        if (Date.now() >= resumeBy) return
        // Restore may have committed before this first hook existed. Re-read
        // after arming it once, and never replace an existing hook owner.
        if (first) { if (!await until.arm()) return; continue }
        if (handoff.restoreUntil === null) continue
        const now = Date.now()
        await until(Math.min(resumeBy, retryAt > now ? retryAt : now + MAINTENANCE_FALLBACK_MS))
      } else {
        retryAt = handoff.retryAt
        await until(Math.min(retryAt, resumeBy ?? Infinity))
      }
    }
  } catch (error) {
    if (questionWake && workflowRunId) await finishQuestionWakeStep(actor, runId, questionWake, workflowRunId, true)
    throw error
  }
  if (questionWake && workflowRunId) await finishQuestionWakeStep(actor, runId, questionWake, workflowRunId, false)
  // This same durable execution owns maintenance, including after a handoff
  // step response was lost. No second lifecycle is started during step replay.
  // A newer question wake taking the run over nudges this one (workflows/wake.ts), which then stops.
  await maintainUntilCap(actor, runId, questionWake && workflowRunId ? () => questionWakeStillOwns(actor, runId, questionWake, workflowRunId) : undefined, until, resumeBy === undefined ? undefined : capAt)
}
