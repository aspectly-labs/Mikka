import {
  assertConversationId,
  computeDurationMs,
  isWorkingConversationStatus,
  normalizeIsoTimestamp,
  toTimestampMs,
  type MikkaConversationId,
  type MikkaConversationStatus,
  type MikkaSubagentConversationId,
  type MikkaSubagentStatus,
  type MikkaThreadConversationId,
  type MikkaTurnStatus,
} from './conversation-protocol-ids'

export const MIKKA_PROTOCOL_ITEM_TYPES = [
  'message',
  'tool',
  'approval',
  'question',
  'subagent_summary',
  'status_notice',
] as const
export type MikkaProtocolItemType = (typeof MIKKA_PROTOCOL_ITEM_TYPES)[number]

export interface MikkaProtocolItemBase {
  readonly id: string
  readonly conversationId?: MikkaConversationId
  readonly turnId?: string | null
  /** Monotonic ordering cursor (stringified bigint for group chats, numeric string for bot chats). */
  readonly position?: string | null
  readonly createdAt: string
  readonly startedAtMs?: number | null
  readonly completedAtMs?: number | null
}

export type MikkaMessageRole = 'user' | 'assistant' | 'system'

export interface MikkaSpeaker {
  readonly kind: 'person' | 'bot' | 'agent' | 'system'
  readonly id: string
  readonly name: string
  readonly avatarUrl?: string | null
  readonly color?: string | null
  readonly shape?: string | null
}

export interface MikkaMessageItem extends MikkaProtocolItemBase {
  readonly type: 'message'
  readonly role: MikkaMessageRole
  readonly text: string
  readonly mine: boolean
  readonly speaker?: MikkaSpeaker | null
  readonly submissionId?: string | null
  readonly streamId?: string | null
  readonly pending?: boolean
  readonly streaming?: boolean
  readonly stopped?: boolean
  readonly dispatchedThreads?: readonly MikkaThreadConversationId[]
  readonly artifactIds?: readonly string[]
  readonly replyToId?: string | null
  readonly imageCount?: number
}

export const MIKKA_TOOL_KINDS = [
  'read',
  'search',
  'shell',
  'edit',
  'web',
  'delegate',
  'todo',
  'other',
] as const
export type MikkaToolKind = (typeof MIKKA_TOOL_KINDS)[number]

export const MIKKA_TOOL_STATUSES = ['running', 'completed', 'failed', 'cancelled'] as const
export type MikkaToolStatus = (typeof MIKKA_TOOL_STATUSES)[number]

export interface MikkaToolItem extends MikkaProtocolItemBase {
  readonly type: 'tool'
  readonly callId: string
  readonly name: string
  readonly displayName?: string | null
  readonly kind: MikkaToolKind
  readonly status: MikkaToolStatus
  readonly target?: string | null
  readonly scope?: string | null
  readonly detail?: string | null
  readonly command?: string | null
  readonly output?: string | null
  readonly outputTruncated?: boolean
  readonly exitCode?: number | null
  readonly durationMs?: number | null
}

export type MikkaApprovalSource = 'pending-action' | 'factory' | 'eve'
export type MikkaApprovalStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'expired'
  | 'executed'
  | 'failed'

export interface MikkaApprovalItem extends MikkaProtocolItemBase {
  readonly type: 'approval'
  readonly approvalId: string
  readonly source: MikkaApprovalSource
  readonly action: string
  readonly title: string
  readonly status: MikkaApprovalStatus
  readonly summary?: string | null
  readonly details?: ReadonlyArray<{ readonly label: string; readonly value: string }>
  readonly canLater?: boolean
  readonly canDismiss?: boolean
}

export type MikkaQuestionStatus = 'pending' | 'answered' | 'dismissed' | 'stale'

export interface MikkaQuestionOption {
  readonly id: string
  readonly title: string
  readonly description?: string | null
  readonly recommended?: boolean
}

export interface MikkaQuestionPrompt {
  readonly id: string
  readonly question: string
  readonly options: readonly MikkaQuestionOption[]
  readonly multiSelect?: boolean
  readonly allowFreeform?: boolean
  readonly recordedAnswer?: string | null
}

export interface MikkaQuestionItem extends MikkaProtocolItemBase {
  readonly type: 'question'
  readonly questionGroupId: string
  readonly status: MikkaQuestionStatus
  readonly prompts: readonly MikkaQuestionPrompt[]
  readonly taskId?: string | null
  readonly taskTitle?: string | null
  readonly canLater?: boolean
  readonly canDismiss?: boolean
}

export interface MikkaSubagentSummaryItem extends MikkaProtocolItemBase {
  readonly type: 'subagent_summary'
  readonly subagentId: MikkaSubagentConversationId
  readonly rawRunId: string
  readonly latestRunId: string
  readonly parentThreadId: MikkaConversationId | null
  readonly name: string
  readonly status: MikkaSubagentStatus
  readonly readOnly: true
  readonly canReply: false
  readonly harness?: string | null
  readonly model?: string | null
  readonly agentRole?: string | null
  readonly brief?: string | null
  readonly summary?: string | null
  readonly profile?: { readonly icon: string; readonly color: string } | null
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly durationMs: number | null
}

export type MikkaNoticeLevel = 'info' | 'warning' | 'error' | 'success'
export type MikkaNoticeKind =
  | 'error'
  | 'quota'
  | 'model_fallback'
  | 'env'
  | 'login'
  | 'stage'
  | 'computer'
  | 'agent_exchange'
  | 'event'
  | 'system'

export interface MikkaStatusNoticeItem extends MikkaProtocolItemBase {
  readonly type: 'status_notice'
  readonly noticeKind: MikkaNoticeKind
  readonly level: MikkaNoticeLevel
  readonly text: string
  readonly code?: string | null
  readonly detail?: string | null
  readonly meta?: Readonly<Record<string, unknown>>
}

export type MikkaProtocolItem =
  | MikkaMessageItem
  | MikkaToolItem
  | MikkaApprovalItem
  | MikkaQuestionItem
  | MikkaSubagentSummaryItem
  | MikkaStatusNoticeItem

export interface MikkaProtocolTurnError {
  readonly message: string
  readonly code?: string | null
}

export interface MikkaProtocolTurn {
  readonly id: string
  readonly conversationId: MikkaConversationId
  readonly rootTurnId: string | null
  readonly status: MikkaTurnStatus
  readonly items: readonly MikkaProtocolItem[]
  readonly error: MikkaProtocolTurnError | null
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly durationMs: number | null
}

export interface GroupItemsIntoTurnsOptions {
  readonly rootTurnId?: string | null
  readonly working?: boolean
  readonly conversationStatus?: MikkaConversationStatus
}

function buildTurnFromBucket(
  conversationId: MikkaConversationId,
  bucket: readonly MikkaProtocolItem[],
  index: number,
  isLast: boolean,
  rootTurnId: string | null,
  activeTail: boolean,
  conversationStatus: MikkaConversationStatus | undefined,
): MikkaProtocolTurn | null {
  const first = bucket[0]
  const last = bucket[bucket.length - 1]
  if (!first || !last) return null
  const turnId = first.turnId ?? `${conversationId}:turn:${index}:${first.id}`
  const errorNotice = [...bucket]
    .reverse()
    .find((item): item is MikkaStatusNoticeItem => item.type === 'status_notice' && item.level === 'error')
  const hasStoppedReply = bucket.some((item) => item.type === 'message' && item.stopped === true)
  const hasStreamingOrPending = bucket.some(
    (item) =>
      (item.type === 'message' && (item.streaming === true || item.pending === true)) ||
      (item.type === 'tool' && item.status === 'running'),
  )

  let status: MikkaTurnStatus
  if (isLast && (activeTail || hasStreamingOrPending)) {
    status = 'in_progress'
  } else if (errorNotice) {
    status = 'failed'
  } else if (hasStoppedReply || (isLast && conversationStatus === 'stopped')) {
    status = 'interrupted'
  } else if (isLast && conversationStatus === 'failed') {
    status = 'failed'
  } else {
    status = 'completed'
  }

  let minStartMs: number | null = null
  let maxEndMs: number | null = null
  for (const item of bucket) {
    const itemStart = toTimestampMs(item.startedAtMs ?? item.createdAt)
    if (itemStart !== null && itemStart > 0 && (minStartMs === null || itemStart < minStartMs)) {
      minStartMs = itemStart
    }
    const itemEnd = toTimestampMs(item.completedAtMs ?? item.createdAt)
    if (itemEnd !== null && itemEnd > 0 && (maxEndMs === null || itemEnd > maxEndMs)) {
      maxEndMs = itemEnd
    }
  }
  const startedAt = normalizeIsoTimestamp(minStartMs ?? first.startedAtMs ?? first.createdAt)
  const completedAt =
    status === 'in_progress'
      ? null
      : normalizeIsoTimestamp(maxEndMs ?? last.completedAtMs ?? last.createdAt)
  return {
    id: turnId,
    conversationId,
    rootTurnId,
    status,
    items: bucket.map((item) => ({ ...item, conversationId: item.conversationId ?? conversationId, turnId })),
    error: errorNotice ? { message: errorNotice.text, code: errorNotice.code ?? null } : null,
    startedAt,
    completedAt,
    durationMs: computeDurationMs(startedAt, completedAt),
  }
}

export function groupItemsIntoTurns(
  conversationId: MikkaConversationId,
  items: readonly MikkaProtocolItem[],
  options: GroupItemsIntoTurnsOptions = {},
): MikkaProtocolTurn[] {
  assertConversationId(conversationId)
  if (items.length === 0) return []

  const buckets: MikkaProtocolItem[][] = []
  let current: MikkaProtocolItem[] = []
  for (const item of items) {
    const startsNewTurn = item.type === 'message' && item.role === 'user' && item.mine
    if (startsNewTurn && current.length > 0) {
      buckets.push(current)
      current = [item]
    } else {
      current.push(item)
    }
  }
  if (current.length > 0) buckets.push(current)

  const rootTurnId = options.rootTurnId ?? null
  const activeTail =
    options.working === true ||
    (options.conversationStatus !== undefined && isWorkingConversationStatus(options.conversationStatus))

  return buckets.flatMap((bucket, index): MikkaProtocolTurn[] => {
    const turn = buildTurnFromBucket(
      conversationId,
      bucket,
      index,
      index === buckets.length - 1,
      rootTurnId,
      activeTail,
      options.conversationStatus,
    )
    return turn ? [turn] : []
  })
}
