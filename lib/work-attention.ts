import type { FactoryStage, FactoryStatus } from './factory/contract'
import { publicFactoryState, type FactoryNeedsYou, type FactoryPublicStage, type FlowStateEvidence } from './factory/public-flow'
import { turnStatus, type ThreadTurnEvidence } from './factory/thread-turn'
import { publicForemanFlow, type ForemanSnapshot } from './factory/foreman'
import type { CompactRunFailure } from './run-failure-view'
import { attemptBlockReason, type TaskStateRun } from './task-state'
import type { UserWorkStatus } from './user-work-status'

const WORK_ATTENTION_KINDS = [
  'question',
  'answered_question',
  'spec_review',
  'pr_review',
  'blocked',
  'failed',
] as const

export type WorkAttentionKind = (typeof WORK_ATTENTION_KINDS)[number]

/** Narrow a 6-value WorkAttentionKind to the 5-value FactoryNeedsYou['kind'] union. */
export function needsYouKindOf(kind: WorkAttentionKind | null): FactoryNeedsYou['kind'] | null {
  return kind && kind !== 'answered_question' ? kind : null
}

export interface WorkFactoryEvidence extends Pick<FlowStateEvidence, 'merged' | 'mergeIssue' | 'accepted' | 'questionSince' | 'finishedAt'> {
  stage: FactoryStage
  status: FactoryStatus
  route?: unknown
  hasAnsweredQuestion?: boolean
  createdAt?: Date | string | null
}

export interface DirectoryWorkStatusMeta {
  foreman?: ForemanSnapshot
  turnStatus?: string | null
  issueStatus?: string | null
  runStatus?: string | null
  runOutcome?: string | null
  pauseReason?: string | null
  stopReason?: string | null
  replaced?: boolean
  fork?: boolean
  approval?: boolean
  offline?: boolean
  failureDetails?: CompactRunFailure | null
  directTurn?: (ThreadTurnEvidence & { finished: boolean; stopRequested: boolean }) | null
  factory?: WorkFactoryEvidence | null
}

export interface DirectoryWorkStatusRow extends DirectoryWorkStatusMeta {
  kind: 'run' | 'chat'
  archived: boolean
  state: 'working' | 'waiting' | 'idle' | 'failed'
  hasOpenPull?: boolean
}

export interface WorkStatusProjection {
  workStatus: UserWorkStatus
  attentionKind: WorkAttentionKind | null
  factoryStage: FactoryPublicStage | null
}

export type InboxAttentionReason =
  | 'needsReply'
  | 'confirm'
  | 'review'
  | 'offline'
  | 'quota'
  | 'api_key'
  | 'access_denied'
  | 'subscription'
  | 'blocked'
  | 'failed'

export interface InboxWorkStatusSource {
  type: 'task' | 'conversation' | 'suggestion'
  pending: boolean
  reason?: InboxAttentionReason | null
  completionAction?: string | null
  factory?: Omit<WorkFactoryEvidence, 'hasAnsweredQuestion'> | null
}

const CLOSED_TASK_STATUSES = new Set(['done', 'canceled', 'cancelled', 'duplicate'])
const ACTIVE_RUN_STATUSES = new Set(['preparing', 'running', 'finishing'])
const BLOCKED_INBOX_REASONS = new Set<InboxAttentionReason>([
  'offline',
  'quota',
  'api_key',
  'access_denied',
  'subscription',
  'blocked',
])

function resolveFactoryFlow(factory: Omit<WorkFactoryEvidence, 'hasAnsweredQuestion'> | null | undefined) {
  if (!factory) return null
  return publicFactoryState(factory, { ...factory, createdAt: factory.createdAt ?? undefined })
}

function projectRunWorkStatus(
  row: DirectoryWorkStatusRow,
  factoryStage: FactoryPublicStage | null,
): WorkStatusProjection | null {
  if (!row.runStatus) return null
  const blocked = attemptBlockReason({
    runId: '',
    status: row.runStatus,
    outcome: (row.runOutcome ?? null) as TaskStateRun['outcome'],
    pauseReason: row.pauseReason === 'human_control' || row.pauseReason === 'quota_exhausted' ? row.pauseReason : null,
    stopReason: row.stopReason ?? null,
    failureDetails: row.failureDetails ?? null,
    deviceOffline: Boolean(row.offline),
  })
  if (blocked) return { workStatus: 'blocked', attentionKind: 'blocked', factoryStage }
  const answered = !row.fork && row.factory?.hasAnsweredQuestion ? 'answered_question' : null
  if (row.approval || (row.runStatus === 'paused' && row.pauseReason === 'human_control')
    || (!answered && (row.runStatus === 'waiting_input' || row.runOutcome === 'needs_input'))) {
    return { workStatus: 'needs_you', attentionKind: 'question', factoryStage }
  }
  if (ACTIVE_RUN_STATUSES.has(row.runStatus)) return { workStatus: 'working', attentionKind: answered, factoryStage }
  if (row.runStatus === 'queued') return { workStatus: 'waiting', attentionKind: answered, factoryStage }
  if (row.runStatus === 'failed' || row.runStatus === 'timed_out' || row.runOutcome === 'failed') {
    return { workStatus: 'blocked', attentionKind: 'failed', factoryStage }
  }
  return null
}

/** Project a conversation directory row into canonical 6-state UserWorkStatus and attentionKind. */
export function projectDirectoryWorkStatus(row: DirectoryWorkStatusRow): WorkStatusProjection {
  if (row.archived) return { workStatus: 'archived', attentionKind: null, factoryStage: null }
  const foreman = publicForemanFlow(row.foreman)
  if (foreman) return {
    workStatus: foreman.workStatus, attentionKind: foreman.needsYou?.kind ?? null, factoryStage: foreman.stage,
  }
  if (row.kind === 'chat') {
    if (row.turnStatus === 'queued') return { workStatus: 'waiting', attentionKind: null, factoryStage: null }
    if (row.state === 'working') return { workStatus: 'working', attentionKind: null, factoryStage: null }
    if (row.state === 'failed') return { workStatus: 'blocked', attentionKind: 'failed', factoryStage: null }
    return { workStatus: 'done', attentionKind: null, factoryStage: null }
  }
  if (row.replaced) return { workStatus: 'done', attentionKind: null, factoryStage: null }
  const normalizedIssue = row.issueStatus?.trim().toLowerCase() ?? null
  if (!row.fork && normalizedIssue && CLOSED_TASK_STATUSES.has(normalizedIssue)) {
    return { workStatus: 'done', attentionKind: null, factoryStage: null }
  }
  const factoryFlow = row.fork ? null : resolveFactoryFlow(row.factory)
  const factoryStage = factoryFlow?.stage ?? null
  if (factoryFlow) {
    if (factoryFlow.stage === 'completed' || factoryFlow.stage === 'cancelled') {
      return { workStatus: 'done', attentionKind: null, factoryStage }
    }
    if (factoryFlow.needsYou) {
      return { workStatus: factoryFlow.workStatus, attentionKind: factoryFlow.needsYou.kind, factoryStage }
    }
  }
  if (!row.fork && !factoryFlow && row.directTurn && row.runStatus) {
    const status = turnStatus({
      status: row.runStatus, outcome: row.runOutcome,
      pauseReason: row.pauseReason === 'human_control' || row.pauseReason === 'quota_exhausted' ? row.pauseReason : null,
      failureDetails: row.failureDetails, deviceOffline: Boolean(row.offline),
      finished: row.directTurn.finished, stopRequested: row.directTurn.stopRequested,
    }, row.directTurn)
    if (status === 'cancelled') return { workStatus: 'done', attentionKind: null, factoryStage: 'cancelled' }
    const fromRun = projectRunWorkStatus(row, 'triage')
    if (fromRun) return fromRun
    if (status === 'passed') return { workStatus: 'done', attentionKind: null, factoryStage: 'completed' }
    if (status === 'waiting') return { workStatus: 'needs_you', attentionKind: 'question', factoryStage: 'triage' }
    return { workStatus: 'blocked', attentionKind: 'blocked', factoryStage: 'triage' }
  }
  const fromRun = projectRunWorkStatus(row, factoryStage)
  if (fromRun) return fromRun
  if (!row.fork && row.factory?.hasAnsweredQuestion) {
    return {
      workStatus: row.factory.status === 'running' ? 'working' : 'waiting',
      attentionKind: 'answered_question',
      factoryStage,
    }
  }
  // An open PR can outlive the decision. Only the Factory's current approval can request another one.
  if (factoryFlow?.stage === 'handoff') return { workStatus: factoryFlow.workStatus, attentionKind: null, factoryStage }
  if ((!row.fork && normalizedIssue === 'review') || row.hasOpenPull) {
    return { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage }
  }
  if (factoryFlow) return { workStatus: factoryFlow.workStatus, attentionKind: null, factoryStage }
  return { workStatus: 'done', attentionKind: null, factoryStage }
}

function inboxAttentionKindFromReason(reason: InboxAttentionReason | null | undefined): WorkAttentionKind | null {
  if (!reason) return null
  if (reason === 'needsReply' || reason === 'confirm') return 'question'
  if (reason === 'review') return 'pr_review'
  if (reason === 'failed') return 'failed'
  return BLOCKED_INBOX_REASONS.has(reason) ? 'blocked' : null
}

/** Project an Inbox source row and tab status into canonical UserWorkStatus, attentionKind, and factoryStage. */
export function projectInboxWorkStatus(
  source: InboxWorkStatusSource,
  status: 'pending' | 'snoozed' | 'done',
): WorkStatusProjection {
  const factoryFlow = resolveFactoryFlow(source.factory)
  const factoryStage = factoryFlow?.stage ?? null
  if (status === 'done') {
    return {
      workStatus: 'done',
      attentionKind: source.completionAction === 'answered' ? 'answered_question' : null,
      factoryStage,
    }
  }
  const attentionKind: WorkAttentionKind | null = factoryFlow?.needsYou?.kind ?? inboxAttentionKindFromReason(source.reason)
  if (status === 'snoozed') {
    return { workStatus: 'waiting', attentionKind, factoryStage }
  }
  if (attentionKind === 'blocked' || attentionKind === 'failed') {
    return { workStatus: 'blocked', attentionKind, factoryStage }
  }
  if (attentionKind === 'question' || attentionKind === 'spec_review' || attentionKind === 'pr_review' || source.type === 'suggestion') {
    return { workStatus: 'needs_you', attentionKind, factoryStage }
  }
  return { workStatus: 'waiting', attentionKind, factoryStage }
}
