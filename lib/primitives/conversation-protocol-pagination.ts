import {
  EPOCH_ISO,
  normalizeIsoTimestamp,
  type MikkaConversationId,
  type TimestampInput,
} from './conversation-protocol-ids'
import type {
  MikkaApprovalItem,
  MikkaApprovalSource,
  MikkaApprovalStatus,
  MikkaProtocolItem,
  MikkaQuestionItem,
  MikkaQuestionStatus,
} from './conversation-protocol-items'

// ── 5. Canonical History Pagination ──────────────────────────────────────────────────────────

export interface MikkaHistoryPage<T = MikkaProtocolItem> {
  /** Items in canonical chronological order (oldest first, newest last). */
  readonly items: readonly T[]
  /** Strictly guaranteed to equal `nextBefore !== null`. */
  readonly hasMore: boolean
  /** Opaque cursor for loading the next older page (`before` / `through`), or `null` when exhausted. */
  readonly nextBefore: string | null
  /** Optional total item count across all pages when reported by the backend. */
  readonly totalItems?: number
}

export type RawHistoryCursor = string | number | bigint | null | undefined

export function normalizeHistoryCursor(value: RawHistoryCursor): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    return value > 0n ? value.toString() : null
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^-?\d+$/.test(trimmed) && (trimmed.startsWith('-') || /^0+$/.test(trimmed))) return null
    return trimmed
  }
  return null
}

export interface NormalizeHistoryPageInput<T> {
  readonly items: readonly T[]
  readonly nextBefore?: RawHistoryCursor
  readonly hasMore?: boolean
  readonly totalItems?: number | null
}

export function normalizeHistoryPage<T>(input: NormalizeHistoryPageInput<T>): MikkaHistoryPage<T> {
  const items = [...input.items]
  const rawCursor = normalizeHistoryCursor(input.nextBefore)
  const nextBefore = input.hasMore === false ? null : rawCursor
  const hasMore = nextBefore !== null

  const totalItems =
    typeof input.totalItems === 'number' &&
    Number.isFinite(input.totalItems) &&
    input.totalItems >= 0
      ? Math.max(items.length, Math.trunc(input.totalItems))
      : undefined

  return totalItems !== undefined
    ? { items, hasMore, nextBefore, totalItems }
    : { items, hasMore, nextBefore }
}

export function assertHistoryPageInvariants<T>(page: MikkaHistoryPage<T>): void {
  const validCursor = page.nextBefore !== null && page.nextBefore.trim().length > 0
  if (page.hasMore !== validCursor) {
    throw new Error(
      `Pagination invariant violated: hasMore=${String(page.hasMore)} with nextBefore=${JSON.stringify(page.nextBefore)}`,
    )
  }
  if (page.nextBefore !== null && page.nextBefore !== page.nextBefore.trim()) {
    throw new Error(`Pagination cursor must be trimmed: ${JSON.stringify(page.nextBefore)}`)
  }
  if (
    page.totalItems !== undefined &&
    (!Number.isInteger(page.totalItems) || page.totalItems < page.items.length)
  ) {
    throw new Error(
      `Pagination totalItems (${String(page.totalItems)}) must be an integer >= items.length (${page.items.length})`,
    )
  }
}

export function mergeHistoryPages<T extends { readonly id: string }>(
  older: MikkaHistoryPage<T>,
  newer: MikkaHistoryPage<T>,
): MikkaHistoryPage<T> {
  assertHistoryPageInvariants(older)
  assertHistoryPageInvariants(newer)

  const newerById = new Map(newer.items.map((item) => [item.id, item]))
  const replacedIds = new Set<string>()
  const combined: T[] = older.items.map((item) => {
    const fresher = newerById.get(item.id)
    if (fresher !== undefined) {
      replacedIds.add(item.id)
      return fresher
    }
    return item
  })
  for (const item of newer.items) {
    if (!replacedIds.has(item.id)) {
      combined.push(item)
    }
  }
  const totalCandidates = [older.totalItems, newer.totalItems].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  )
  const totalItems =
    totalCandidates.length > 0 ? Math.max(combined.length, ...totalCandidates) : undefined

  return normalizeHistoryPage({
    items: combined,
    hasMore: older.hasMore,
    nextBefore: older.nextBefore,
    totalItems,
  })
}

// ── 6. Shared Item Normalizers (Approval & Question) ─────────────────────────────────────────

export interface ApprovalItemInput {
  readonly id: string
  readonly conversationId?: MikkaConversationId
  readonly source?: MikkaApprovalSource
  readonly action: string
  readonly title?: string | null
  readonly status?: string | null
  readonly summary?: string | null
  readonly context?: { readonly summary?: string; readonly start?: string; readonly end?: string } | null
  readonly details?: ReadonlyArray<{ readonly label: string; readonly value: string }>
  readonly createdAt?: TimestampInput
  readonly canLater?: boolean
  readonly canDismiss?: boolean
}

function normalizeApprovalStatus(status: string | null | undefined): MikkaApprovalStatus {
  const normalized = status?.trim().toLowerCase() ?? 'pending'
  switch (normalized) {
    case 'approved':
      return 'approved'
    case 'declined':
    case 'denied':
    case 'rejected':
    case 'cancelled':
    case 'canceled':
      return 'declined'
    case 'expired':
      return 'expired'
    case 'executed':
    case 'completed':
    case 'succeeded':
      return 'executed'
    case 'failed':
    case 'error':
      return 'failed'
    default:
      return 'pending'
  }
}

export function normalizeApprovalItem(input: ApprovalItemInput): MikkaApprovalItem {
  const createdAt = normalizeIsoTimestamp(input.createdAt) ?? EPOCH_ISO
  const summary = input.summary?.trim() || input.context?.summary?.trim() || null
  return {
    type: 'approval',
    id: `approval:${input.id}`,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    approvalId: input.id,
    source: input.source ?? 'pending-action',
    action: input.action,
    title: input.title?.trim() || input.action,
    status: normalizeApprovalStatus(input.status),
    summary,
    ...(input.details && input.details.length > 0 ? { details: [...input.details] } : {}),
    ...(input.canLater !== undefined ? { canLater: input.canLater } : {}),
    ...(input.canDismiss !== undefined ? { canDismiss: input.canDismiss } : {}),
    createdAt,
  }
}

export interface QuestionPromptInput {
  readonly id: string
  readonly question: string
  readonly options?: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly description?: string | null
    readonly recommended?: boolean
  }>
  readonly multiSelect?: boolean
  readonly allowFreeform?: boolean
  readonly recordedAnswer?: string | null
}

export interface QuestionItemInput {
  readonly id: string
  readonly conversationId?: MikkaConversationId
  readonly status?: MikkaQuestionStatus
  readonly prompts: readonly QuestionPromptInput[]
  readonly taskId?: string | null
  readonly taskTitle?: string | null
  readonly createdAt?: TimestampInput
  readonly canLater?: boolean
  readonly canDismiss?: boolean
}

export function normalizeQuestionItem(input: QuestionItemInput): MikkaQuestionItem {
  const createdAt = normalizeIsoTimestamp(input.createdAt) ?? EPOCH_ISO
  return {
    type: 'question',
    id: `question:${input.id}`,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    questionGroupId: input.id,
    status: input.status ?? 'pending',
    prompts: input.prompts.map((prompt) => ({
      id: prompt.id,
      question: prompt.question,
      options: (prompt.options ?? []).map((opt) => ({
        id: opt.id,
        title: opt.title,
        ...(opt.description !== undefined ? { description: opt.description } : {}),
        ...(opt.recommended !== undefined ? { recommended: opt.recommended } : {}),
      })),
      ...(prompt.multiSelect !== undefined ? { multiSelect: prompt.multiSelect } : {}),
      ...(prompt.allowFreeform !== undefined ? { allowFreeform: prompt.allowFreeform } : {}),
      ...(prompt.recordedAnswer !== undefined ? { recordedAnswer: prompt.recordedAnswer } : {}),
    })),
    taskId: input.taskId ?? null,
    taskTitle: input.taskTitle ?? null,
    ...(input.canLater !== undefined ? { canLater: input.canLater } : {}),
    ...(input.canDismiss !== undefined ? { canDismiss: input.canDismiss } : {}),
    createdAt,
  }
}
