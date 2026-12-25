import {
  botConversationId,
  EPOCH_ISO,
  isValidConversationRawId,
  normalizeConversationStatus,
  normalizeCount,
  normalizeIsoTimestamp,
  parseConversationId,
  threadConversationId,
  toTimestampMs,
  type MikkaBotConversationId,
  type MikkaThreadConversationId,
  type TimestampInput,
} from './conversation-protocol-ids'
import type {
  MikkaNoticeKind,
  MikkaProtocolItem,
  MikkaSpeaker,
  MikkaToolStatus,
} from './conversation-protocol-items'
import {
  normalizeApprovalItem,
  normalizeHistoryPage,
  normalizeQuestionItem,
  type ApprovalItemInput,
  type MikkaHistoryPage,
  type QuestionItemInput,
} from './conversation-protocol-pagination'
import type { MikkaBotConversationShell } from './conversation-protocol-shells'

export interface BotShellInput {
  readonly id: string
  readonly name?: string | null
  readonly title?: string | null
  readonly working?: boolean
  readonly status?: string | null
  readonly error?: string | null
  readonly line?: string | null
  readonly preview?: string | null
  readonly at?: TimestampInput
  readonly createdAt?: TimestampInput
  readonly updatedAt?: TimestampInput
  readonly unreadCount?: number | string | null
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly coordinator?: boolean
  readonly color?: string | null
  readonly shape?: string | null
  readonly readOnly?: boolean
  readonly canReply?: boolean
  readonly canRetry?: boolean
}

export function normalizeBotShell(input: BotShellInput): MikkaBotConversationShell {
  const id = botConversationId(input.id)
  const readOnly = input.readOnly === true || input.canReply === false
  const canReply = !readOnly
  const canRetry = canReply && input.canRetry !== false
  const createdAt = normalizeIsoTimestamp(input.createdAt ?? input.at)
  const updatedAt =
    normalizeIsoTimestamp(input.updatedAt) ??
    normalizeIsoTimestamp(input.at) ??
    createdAt ??
    EPOCH_ISO
  const status = normalizeConversationStatus({
    status: input.status,
    working: input.working,
    error: input.error,
  })
  const unreadCount = normalizeCount(input.unreadCount)

  return {
    kind: 'bot',
    id,
    rawId: input.id,
    title: input.title?.trim() || input.name?.trim() || 'Bot',
    status,
    readOnly,
    canReply,
    canRetry,
    createdAt,
    updatedAt,
    finishedAt: null,
    issueId: null,
    parentThreadId: null,
    preview: input.preview ?? input.line ?? null,
    ...(unreadCount !== undefined ? { unreadCount } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
    ...(input.coordinator !== undefined ? { coordinator: input.coordinator } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.shape !== undefined ? { shape: input.shape } : {}),
  }
}

export interface BotChatToolInput {
  readonly call: string
  readonly name: string
  readonly state: 'running' | 'done' | 'error' | string
  readonly displayName?: string | null
  readonly target?: string | null
}

export interface BotChatItemInput {
  readonly id?: string | null
  readonly submissionId?: string | null
  readonly position: number
  readonly from: 'person' | 'coordinator' | 'event'
  readonly text: string
  readonly createdAt: TimestampInput
  readonly pending?: boolean
  readonly stopped?: boolean
  readonly welcome?: boolean
  readonly streamId?: string | null
  readonly images?: number
  readonly tools?: readonly string[]
  readonly threads?: readonly string[]
  readonly artifacts?: readonly string[]
  readonly activity?: {
    readonly tools?: readonly BotChatToolInput[]
    readonly thought?: boolean
  } | null
  readonly failure?: { readonly code?: string; readonly detail?: string; readonly text?: string } | unknown
  readonly line?: { readonly kind?: string; readonly [key: string]: unknown } | null
  readonly notice?: { readonly kind?: string; readonly [key: string]: unknown } | null
}

export interface BotHistoryInput {
  readonly items: readonly BotChatItemInput[]
  readonly historyBefore?: number | string | null
  readonly totalItems?: number | null
  readonly approvals?: readonly ApprovalItemInput[]
  readonly questions?: readonly QuestionItemInput[]
  readonly botSpeaker?: Omit<MikkaSpeaker, 'kind'> | null
}

function normalizeBotToolStatus(state: string): MikkaToolStatus {
  switch (state.trim().toLowerCase()) {
    case 'running':
      return 'running'
    case 'error':
    case 'failed':
      return 'failed'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    default:
      return 'completed'
  }
}

function extractFailureNotice(failure: unknown): { text: string; code: string | null } | null {
  if (!failure) return null
  if (typeof failure === 'string' && failure.trim()) {
    return { text: failure.trim(), code: null }
  }
  if (typeof failure === 'object' && !Array.isArray(failure)) {
    const rec = failure as Record<string, unknown>
    const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : null
    const text =
      (typeof rec.text === 'string' && rec.text.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      (typeof rec.detail === 'string' && rec.detail.trim()) ||
      code ||
      'Turn failed'
    return { text, code }
  }
  return { text: 'Turn failed', code: null }
}

function safeThreadIdList(ids: readonly string[] | undefined): MikkaThreadConversationId[] | undefined {
  if (!ids || ids.length === 0) return undefined
  const mapped: MikkaThreadConversationId[] = []
  for (const runId of ids) {
    if (isValidConversationRawId(runId)) {
      mapped.push(threadConversationId(runId))
    } else {
      const parsed = parseConversationId(runId)
      if (parsed?.kind === 'thread') mapped.push(parsed.id)
    }
  }
  return mapped.length > 0 ? mapped : undefined
}

function pushFailureItem(
  items: MikkaProtocolItem[],
  conversationId: MikkaBotConversationId,
  key: string,
  position: string | null,
  createdAt: string,
  createdAtMs: number | null,
  rawFailure: unknown,
): void {
  const failure = extractFailureNotice(rawFailure)
  if (!failure) return
  items.push({
    type: 'status_notice',
    id: `failure:${key}`,
    conversationId,
    position,
    createdAt,
    startedAtMs: createdAtMs,
    completedAtMs: createdAtMs,
    noticeKind: 'error',
    level: 'error',
    text: failure.text,
    code: failure.code,
  })
}

function pushBotCoordinatorRow(
  items: MikkaProtocolItem[],
  conversationId: MikkaBotConversationId,
  botSpeaker: MikkaSpeaker | null,
  row: BotChatItemInput,
  key: string,
  position: string | null,
  createdAt: string,
  createdAtMs: number | null,
): void {
  const activityTools: readonly BotChatToolInput[] =
    row.activity?.tools && row.activity.tools.length > 0
      ? row.activity.tools
      : (row.tools ?? []).map((name, toolIndex) => ({
          call: `${key}:legacy-tool:${toolIndex}`,
          name,
          state: 'done',
        }))
  for (const [toolIndex, tool] of activityTools.entries()) {
    const toolStatus = normalizeBotToolStatus(tool.state)
    items.push({
      type: 'tool',
      id: `tool:${key}:${tool.call || toolIndex}`,
      conversationId,
      position,
      createdAt,
      startedAtMs: createdAtMs,
      completedAtMs: toolStatus === 'running' ? null : createdAtMs,
      callId: tool.call || `${key}:tool:${toolIndex}`,
      name: tool.name,
      displayName: tool.displayName ?? null,
      kind: 'other',
      status: toolStatus,
      target: tool.target ?? null,
    })
  }
  const dispatchedThreads = safeThreadIdList(row.threads)
  const artifactIds = row.artifacts && row.artifacts.length > 0 ? [...row.artifacts] : undefined
  const hasReplyContent =
    row.text.trim().length > 0 ||
    (dispatchedThreads !== undefined && dispatchedThreads.length > 0) ||
    (artifactIds !== undefined && artifactIds.length > 0) ||
    row.stopped === true
  if (hasReplyContent) {
    items.push({
      type: 'message',
      id: key,
      conversationId,
      position,
      createdAt,
      startedAtMs: createdAtMs,
      completedAtMs: createdAtMs,
      role: 'assistant',
      text: row.text,
      mine: false,
      ...(botSpeaker ? { speaker: botSpeaker } : {}),
      streamId: row.streamId ?? null,
      ...(row.stopped === true ? { stopped: true } : {}),
      ...(dispatchedThreads ? { dispatchedThreads } : {}),
      ...(artifactIds ? { artifactIds } : {}),
    })
  }
  pushFailureItem(items, conversationId, key, position, createdAt, createdAtMs, row.failure)
}

export function normalizeBotHistoryPage(
  botId: string,
  input: BotHistoryInput,
): MikkaHistoryPage<MikkaProtocolItem> {
  const conversationId = botConversationId(botId)
  const items: MikkaProtocolItem[] = []
  const botSpeaker: MikkaSpeaker | null = input.botSpeaker ? { kind: 'bot', ...input.botSpeaker } : null

  for (const row of input.items) {
    const key = row.id ?? row.submissionId ?? `${row.position}:${row.from}`
    const createdAt = normalizeIsoTimestamp(row.createdAt) ?? EPOCH_ISO
    const createdAtMs = toTimestampMs(createdAt)
    const position = Number.isFinite(row.position) ? String(row.position) : null
    if (row.welcome === true && !row.failure && !row.text.trim()) continue
    if (row.from === 'event') {
      const noticeKind: MikkaNoticeKind = row.notice ? 'model_fallback' : 'event'
      items.push({
        type: 'status_notice',
        id: `event:${key}`,
        conversationId,
        position,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        noticeKind,
        level: 'info',
        text: row.text,
        code: typeof row.line?.kind === 'string' ? row.line.kind : null,
        ...(row.line ? { meta: row.line } : row.notice ? { meta: row.notice } : {}),
      })
      continue
    }
    if (row.from === 'person') {
      items.push({
        type: 'message',
        id: key,
        conversationId,
        position,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: row.pending ? null : createdAtMs,
        role: 'user',
        text: row.text,
        mine: true,
        submissionId: row.submissionId ?? null,
        ...(row.pending === true ? { pending: true } : {}),
        ...(typeof row.images === 'number' && row.images > 0 ? { imageCount: row.images } : {}),
      })
      pushFailureItem(items, conversationId, key, position, createdAt, createdAtMs, row.failure)
      continue
    }
    pushBotCoordinatorRow(items, conversationId, botSpeaker, row, key, position, createdAt, createdAtMs)
  }

  for (const approval of input.approvals ?? []) {
    items.push(normalizeApprovalItem({ ...approval, conversationId }))
  }
  for (const question of input.questions ?? []) {
    items.push(normalizeQuestionItem({ ...question, conversationId }))
  }

  return normalizeHistoryPage({
    items,
    nextBefore: input.historyBefore,
    totalItems: input.totalItems,
  })
}
