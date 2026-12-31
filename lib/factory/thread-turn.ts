import type { RunReport } from '@mikka/protocol/run'
import { chatFailure, type ChatFailure } from '../chat-failure'
import type { CoordinatorChatState } from '../coordinator/chat-state'
import type { agentRuns } from '../db/schema'
import { attemptBlockReason, type TaskStateRun } from '../task-state'
import type { FactoryOutcome, FactoryStatus } from './contract'
import type { Delegation } from './foreman-decision'
import { FactoryError } from './contract'
import { evaluateBlueprintNextStage } from './blueprint-engine'
import { blueprintReceipt, CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import { publicFactoryState, type FactoryFlowView } from './public-flow'

type TurnOutcome = Extract<FactoryOutcome, 'answer' | 'deliverable'>
export type ThreadTurnEvidence = { delegated?: boolean; outcome: string | null; stopReason: string | null; question: boolean | null }
export type ThreadFactoryFlow = Pick<FactoryFlowView, 'stage' | 'stages' | 'completion' | 'workStatus' | 'needsYou'>

export type BotChatLatestTurn =
  | { kind: 'reply'; createdAt: Date | string; stopped?: boolean }
  | { kind: 'welcome_failed'; createdAt: Date | string; failure: ChatFailure }
  | { kind: 'welcome_failed'; createdAt: Date | string; error: string; failureCategory?: string | null }
  | { kind: 'person'; createdAt: Date | string; pending?: boolean; native?: boolean; failure?: ChatFailure; error?: string; failureCategory?: string | null }

type BotChatTurnInput = {
  enabled?: boolean
  state: CoordinatorChatState
  latestTurn: BotChatLatestTurn | null
  errorSince?: Date | string | null
  failureCategory?: string | null
}

/** Settle once under the run lock. lastReply comes from this run's committed
 * text deltas, including native turns which leave the report summary empty. */
export function settleThreadTurn(run: typeof agentRuns.$inferSelect, report: RunReport, hasArtifact: boolean): TurnOutcome | undefined {
  const route = run.agentDefinition?.factoryExecution
  if (route?.entrypoint !== 'thread' || route.initialStage !== 'execute' || report.verify.status === 'failed' ||
    report.blockedOn || report.question || report.openQuestions.length || report.providerFailure || report.awaitingCi) return
  const changed = report.filesChanged.length || report.deliverableCommit || report.publish?.commit || report.publish?.pushed
  // A screenshot or a check can substantiate a finding. Neither upgrades a
  // read-only assignment to a delivery, even when an artifact was attached.
  if (route.outcome === 'answer' && changed) return
  const delivered = route.outcome !== 'answer' && (hasArtifact || changed || report.plan || report.reviewVerdict ||
    report.check || report.visualEvidence?.length)
  if (!delivered && !report.summary.trim() && !run.lastReply?.trim()) return
  const outcome = delivered ? 'deliverable' : 'answer'
  if (turnCompletion(outcome, run.issueId === null).matchedTransition.to === 'completed') return outcome
}

function turnCompletion(outcome: TurnOutcome, standalone: boolean) {
  return evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: 'execute', outcome,
    directDelivery: standalone && outcome === 'deliverable',
  })
}

/** Only a delegated worker can submit a run report. Eve settles its own
 * direct answers in the Foreman transaction, without entering this path. */
export function directThreadReceipt(outcome: TurnOutcome, decision: Delegation) {
  const exit = turnCompletion(outcome, true)
  if (decision.stage !== 'execute' || exit.matchedTransition.to !== 'completed' ||
    (decision.outcome === 'answer' && outcome !== 'answer'))
    throw new FactoryError('factoryTransition')
  return blueprintReceipt([...decision.transitionIds, ...exit.transitionIds])
}

type CurrentTurn = Pick<TaskStateRun, 'failureDetails' | 'deviceOffline' | 'pauseReason'> & {
  runId?: string; status: string; outcome?: string | null; stopRequestedAt: Date | null
  createdAt: Date; finishedAt: Date | null
}

type TurnSignals = Omit<CurrentTurn, 'createdAt' | 'finishedAt' | 'stopRequestedAt'> & { finished: boolean; stopRequested: boolean }

/** Directory counts and thread detail consume the same evidence. No prompt or reply text is needed. */
export function turnStatus(run: TurnSignals, { stopReason, question, outcome }: ThreadTurnEvidence): FactoryStatus {
  if (run.status === 'cancelled' || (run.finished && run.stopRequested)) return 'cancelled'
  if (attemptBlockReason({ ...run, runId: run.runId ?? '', outcome: run.outcome === 'blocked' ? 'blocked' : null, stopReason })) return 'blocked'
  if (run.status === 'failed' || run.outcome === 'failed') return 'failed'
  if (stopReason === 'blocked') return 'blocked'
  if (run.status === 'waiting_input' || run.pauseReason === 'human_control' || stopReason === 'asked_human' ||
    run.outcome === 'needs_input' || question) return 'waiting'
  if (run.status === 'stopped') return 'cancelled'
  if (run.status === 'succeeded') return run.finished && (outcome === 'answer' || outcome === 'deliverable') && run.outcome !== 'idle' ? 'passed' : 'blocked'
  return run.status === 'queued' ? 'pending' : 'running'
}

/** A native worker started by the Foreman visits implementation even
 * while waiting for input or when it returns a text answer. */
export function publicThreadTurn(run: CurrentTurn, evidence: ThreadTurnEvidence): ThreadFactoryFlow {
  return projectThreadTurn({ ...run, finished: Boolean(run.finishedAt), stopRequested: Boolean(run.stopRequestedAt) }, evidence)
}

export function projectThreadTurn(run: TurnSignals & Partial<Pick<CurrentTurn,'createdAt'|'finishedAt'>>, evidence: ThreadTurnEvidence): ThreadFactoryFlow {
  const outcome = evidence.outcome === 'answer' || evidence.outcome === 'deliverable' ? evidence.outcome : undefined
  const status = turnStatus(run, evidence)
  const stage = evidence.delegated || status === 'passed' ? 'execute' : 'clarify'
  const flow = publicFactoryState(
    { stage, status, issueId: null, route: { factoryExecution: { entrypoint: 'thread' } } },
    { outcome: status === 'passed' ? outcome : undefined, createdAt: run.createdAt, finishedAt: run.finishedAt },
  )
  if (evidence.delegated || flow.completion === 'delivered') return { ...flow,
    stages: flow.stage === 'implement' ? ['triage', 'implement'] : ['triage', 'implement', flow.stage] }
  return { ...flow, stages: flow.stage === 'triage' ? ['triage'] : ['triage', flow.stage] }
}

const BLOCKED_FAILURE_CATEGORIES = new Set(['quota', 'subscription', 'api_key', 'access_denied', 'model_unavailable'])
const BLOCKED_CLOUD_CODES = new Set(['cloud_quota_exhausted', 'cloud_not_connected', 'cloud_server_revoked', 'cloud_access_denied', 'cloud_scope_missing'])

function isBlockedChatFailure(failure: ChatFailure, failureCategory?: string | null): boolean {
  if (failure.kind === 'hosted' || failure.kind === 'subscription' || failure.rejection) return true
  if (failure.kind === 'failed' && (failure.reason === 'balance' || failure.reason === 'modelRequired')) return true
  if (failure.kind === 'failed' && failure.cloudCode && BLOCKED_CLOUD_CODES.has(failure.cloudCode)) return true
  const category = failure.failureDetails?.category ?? failureCategory
  return Boolean(category && BLOCKED_FAILURE_CATEGORIES.has(category))
}

function failureStatus(failure: ChatFailure | null, failureCategory?: string | null): Extract<FactoryStatus, 'blocked' | 'failed'> {
  return failure && isBlockedChatFailure(failure, failureCategory) ? 'blocked' : 'failed'
}

function botChatFailureFlow(
  status: Extract<FactoryStatus, 'blocked' | 'failed'>,
  since: Date | string | null | undefined,
): ThreadFactoryFlow {
  // Deterministic persisted timestamp only so repeated polls keep a stable ETag.
  const at = since ?? new Date(0)
  const flow = publicFactoryState({ stage: 'clarify', status }, { createdAt: at, finishedAt: at })
  return { ...flow, stages: ['triage'] }
}

function turnFailureFlow(
  turn: { createdAt: Date | string; failure?: ChatFailure; error?: string; failureCategory?: string | null },
): ThreadFactoryFlow {
  const failure = turn.failure ?? chatFailure({ working: false, error: turn.error ?? null })
  return botChatFailureFlow(failureStatus(failure, turn.failureCategory), turn.createdAt)
}

/** Bot Home Chat converges on the same Warp Factory projection as direct threads:
 * visited-only stages, deterministic attention timestamps, and never inventing an answer. */
export function publicBotChatTurn(input: BotChatTurnInput): ThreadFactoryFlow | undefined {
  const enabled = input.enabled ?? true
  if (enabled && input.state.working) {
    const flow = publicFactoryState({ stage: 'clarify', status: 'running' })
    return { ...flow, stages: ['triage'] }
  }
  if (input.state.error !== null) {
    const failure = chatFailure({
      working: false,
      error: input.state.error,
      cause: input.state.cause,
      failureDetails: input.state.failureDetails,
    })
    // Eve clears lastFailure when persisting lastError, so wake errors with a blocked cause must inspect cause directly.
    const causeFailure = input.state.cause
      ? chatFailure({ working: false, error: input.state.cause, failureDetails: input.state.failureDetails })
      : null
    const status = failureStatus(failure, input.failureCategory) === 'blocked'
      || failureStatus(causeFailure, input.failureCategory) === 'blocked'
      ? 'blocked'
      : 'failed'
    return botChatFailureFlow(status, input.errorSince ?? input.latestTurn?.createdAt)
  }
  const latest = input.latestTurn
  if (!latest) return undefined
  if (latest.kind === 'welcome_failed') return turnFailureFlow(latest)
  if (latest.kind === 'reply') {
    if (latest.stopped) {
      const flow = publicFactoryState({ stage: 'clarify', status: 'cancelled' })
      return { ...flow, stages: ['triage', flow.stage] }
    }
    // A reply without the matching Factory handoff can be a wake or a tool summary.
    return undefined
  }
  if (latest.pending) return undefined
  if (latest.failure || latest.error) return turnFailureFlow(latest)
  if (latest.native || !enabled) return undefined
  return botChatFailureFlow('failed', latest.createdAt)
}
