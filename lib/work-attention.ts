import type { FactoryStage, FactoryStatus } from './factory/contract'
import { publicFactoryState, type FactoryPublicStage } from './factory/public-flow'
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

export interface WorkFactoryEvidence {
  stage: FactoryStage
  status: FactoryStatus
  route?: unknown
  merged?: boolean
  accepted?: boolean
  questionSince?: Date | string | null
  hasAnsweredQuestion?: boolean
  createdAt?: Date | string | null
  finishedAt?: Date | string | null
}

export interface DirectoryWorkStatusMeta {
  turnStatus?: string | null
  issueStatus?: string | null
  runStatus?: string | null
  runOutcome?: string | null
  pauseReason?: string | null
  stopReason?: string | null
  replaced?: boolean
  approval?: boolean
  offline?: boolean
  failureCategory?: string | null
  failureCode?: string | null
  factoryOutcome?: string | null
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
  factory?: WorkFactoryEvidence | null
}

const CLOSED_TASK_STATUSES = new Set(['done', 'canceled', 'cancelled', 'duplicate'])
const ACTIVE_RUN_STATUSES = new Set(['preparing', 'running', 'finishing'])
const TERMINAL_DONE_RUN_STATUSES = new Set(['succeeded', 'stopped', 'cancelled'])
const BLOCKED_FAILURE_CATEGORIES = new Set(['quota', 'subscription', 'api_key', 'access_denied'])
const BLOCKED_INBOX_REASONS = new Set<InboxAttentionReason>([
  'offline',
  'quota',
  'api_key',
  'access_denied',
  'subscription',
  'blocked',
])

function resolveFactoryFlow(factory: WorkFactoryEvidence | null | undefined) {
  if (!factory) return null
  return publicFactoryState(
    { stage: factory.stage, status: factory.status, route: factory.route },
    {
      merged: factory.merged,
      accepted: factory.accepted,
      questionSince: factory.questionSince,
      createdAt: factory.createdAt ?? undefined,
      finishedAt: factory.finishedAt,
    },
  )
}

function isRunBlocked(row: DirectoryWorkStatusMeta): boolean {
  if (row.offline || row.stopReason === 'device_lost' || row.stopReason === 'quota_exhausted') return true
  if (row.runStatus === 'paused' && row.pauseReason !== 'human_control') return true
  if (row.failureCategory && BLOCKED_FAILURE_CATEGORIES.has(row.failureCategory)) return true
  return row.failureCode === 'run_quota_exceeded' || row.runOutcome === 'blocked'
}

function isRunNeedsYou(row: DirectoryWorkStatusMeta): boolean {
  return Boolean(
    row.approval
    || row.runStatus === 'waiting_input'
    || (row.runStatus === 'paused' && row.pauseReason === 'human_control')
    || row.runOutcome === 'needs_input',
  )
}

function projectRunWorkStatus(
  row: DirectoryWorkStatusRow,
  factoryStage: FactoryPublicStage | null,
): WorkStatusProjection | null {
  if (row.replaced || !row.runStatus) return null
  if (isRunBlocked(row)) return { workStatus: 'blocked', attentionKind: 'blocked', factoryStage }
  if (isRunNeedsYou(row)) return { workStatus: 'needs_you', attentionKind: 'question', factoryStage }
  const answered = row.factory?.hasAnsweredQuestion ? 'answered_question' : null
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
  if (row.kind === 'chat') {
    if (row.turnStatus === 'queued') return { workStatus: 'waiting', attentionKind: null, factoryStage: null }
    if (row.state === 'working') return { workStatus: 'working', attentionKind: null, factoryStage: null }
    if (row.state === 'failed') return { workStatus: 'blocked', attentionKind: 'failed', factoryStage: null }
    return { workStatus: 'done', attentionKind: null, factoryStage: null }
  }
  const normalizedIssue = row.issueStatus?.trim().toLowerCase() ?? null
  if (normalizedIssue && CLOSED_TASK_STATUSES.has(normalizedIssue)) {
    return { workStatus: 'done', attentionKind: null, factoryStage: null }
  }
  const factoryFlow = resolveFactoryFlow(row.factory)
  const factoryStage = factoryFlow?.stage ?? null
  if (factoryFlow) {
    if (factoryFlow.stage === 'completed' || factoryFlow.stage === 'cancelled') {
      return { workStatus: 'done', attentionKind: null, factoryStage }
    }
    if (factoryFlow.needsYou) {
      return { workStatus: factoryFlow.workStatus, attentionKind: factoryFlow.needsYou.kind, factoryStage }
    }
  }
  const fromRun = projectRunWorkStatus(row, factoryStage)
  if (fromRun) return fromRun
  if (row.factory?.hasAnsweredQuestion) {
    return {
      workStatus: row.factory.status === 'running' ? 'working' : 'waiting',
      attentionKind: 'answered_question',
      factoryStage,
    }
  }
  if (normalizedIssue === 'review' || row.hasOpenPull) {
    return { workStatus: 'needs_you', attentionKind: 'pr_review', factoryStage }
  }
  if (factoryFlow) return { workStatus: factoryFlow.workStatus, attentionKind: null, factoryStage }
  if (
    row.replaced
    || row.factoryOutcome === 'answer'
    || row.factoryOutcome === 'deliverable'
    || (row.runStatus && TERMINAL_DONE_RUN_STATUSES.has(row.runStatus))
  ) {
    return { workStatus: 'done', attentionKind: null, factoryStage }
  }
  if (row.state === 'working') return { workStatus: 'working', attentionKind: null, factoryStage }
  if (row.state === 'failed') return { workStatus: 'blocked', attentionKind: 'failed', factoryStage }
  if (row.state === 'waiting') return { workStatus: 'waiting', attentionKind: null, factoryStage }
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
  const attentionKind: WorkAttentionKind | null = factoryFlow?.needsYou?.kind
    ?? (source.factory?.hasAnsweredQuestion && !source.reason ? 'answered_question' : inboxAttentionKindFromReason(source.reason))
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
