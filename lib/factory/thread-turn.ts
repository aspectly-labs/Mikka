import type { RunReport } from '@mikka/protocol/run'
import type { agentRuns } from '../db/schema'
import { nextStageForOutcome, type FactoryOutcome, type FactoryStatus } from './contract'
import { factoryWorkStatus, publicFactoryState, type FactoryFlowView } from './public-flow'

type TurnOutcome = Extract<FactoryOutcome, 'answer' | 'deliverable'>
export type ThreadTurnEvidence = { outcome: string | null; stopReason: string | null; question: boolean | null }
export type ThreadFactoryFlow = Pick<FactoryFlowView, 'stage' | 'stages' | 'completion' | 'workStatus' | 'needsYou'>

/** Settle once under the run lock. lastReply comes from this run's committed
 * text deltas, including native turns which leave the report summary empty. */
export function settleThreadTurn(run: typeof agentRuns.$inferSelect, report: RunReport, hasArtifact: boolean): TurnOutcome | undefined {
  const route = run.agentDefinition?.factoryExecution
  if (route?.entrypoint !== 'thread' || route.initialStage !== 'execute' || report.verify.status === 'failed' ||
    report.blockedOn || report.question || report.openQuestions.length || report.providerFailure || report.awaitingCi) return
  if (hasArtifact || report.filesChanged.length || report.deliverableCommit || report.publish?.commit || report.publish?.pushed ||
    run.agentDefinition?.workspaceReview || report.plan || report.reviewVerdict || report.check ||
    report.verificationCommand || report.visualEvidence?.length) return 'deliverable'
  if (!report.summary.trim() && !run.lastReply?.trim()) return
  if (!nextStageForOutcome(route.initialStage, { flowVersion: 2, outcome: 'answer' })) return 'answer'
}

type CurrentTurn = {
  status: string; outcome?: string | null; pauseReason?: string | null; stopRequestedAt: Date | null
  createdAt: Date; finishedAt: Date | null
}

function turnStatus(run: CurrentTurn, { stopReason, question }: ThreadTurnEvidence, outcome?: TurnOutcome): FactoryStatus {
  if (run.status === 'cancelled' || (run.finishedAt && run.stopRequestedAt)) return 'cancelled'
  if (run.status === 'failed' || run.outcome === 'failed') return 'failed'
  if (stopReason === 'blocked' || run.outcome === 'blocked' || run.pauseReason === 'quota_exhausted') return 'blocked'
  if (run.status === 'waiting_input' || run.pauseReason === 'human_control' || stopReason === 'asked_human' ||
    run.outcome === 'needs_input' || question) return 'waiting'
  if (run.status === 'stopped') return 'cancelled'
  if (run.status === 'succeeded') return run.finishedAt && outcome && run.outcome !== 'idle' ? 'passed' : 'blocked'
  return run.status === 'queued' ? 'pending' : 'running'
}

/** Only the current direct turn is visible. Its one worker can answer in
 * triage. Producing a file also visits implementation, without Task acceptance. */
export function publicThreadTurn(run: CurrentTurn, evidence: ThreadTurnEvidence): ThreadFactoryFlow {
  const outcome = evidence.outcome === 'answer' || evidence.outcome === 'deliverable' ? evidence.outcome : undefined
  const status = turnStatus(run, evidence, outcome)
  const stage = status === 'passed' ? 'execute' : 'clarify'
  if (status === 'passed' && outcome === 'deliverable') {
    return { stage: 'completed', stages: ['triage', 'implement', 'completed'],
      workStatus: factoryWorkStatus({ stage, status }, { stage: 'completed' }) }
  }
  const flow = publicFactoryState({ stage, status }, { outcome, createdAt: run.createdAt, finishedAt: run.finishedAt })
  return { ...flow, stages: flow.stage === 'triage' ? ['triage'] : ['triage', flow.stage] }
}
