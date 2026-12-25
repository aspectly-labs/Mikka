import {
  EPOCH_ISO,
  isValidConversationRawId,
  normalizeConversationStatus,
  normalizeCount,
  normalizeIsoTimestamp,
  resolveParentThreadId,
  subagentConversationId,
  threadConversationId,
  toTimestampMs,
  type MikkaConversationId,
  type TimestampInput,
} from './conversation-protocol-ids'
import {
  MIKKA_TOOL_KINDS,
  type MikkaProtocolItem,
  type MikkaSubagentSummaryItem,
  type MikkaToolKind,
  type MikkaToolStatus,
} from './conversation-protocol-items'
import {
  normalizeApprovalItem,
  normalizeHistoryPage,
  normalizeQuestionItem,
  type ApprovalItemInput,
  type MikkaHistoryPage,
  type QuestionItemInput,
  type RawHistoryCursor,
} from './conversation-protocol-pagination'
import type { MikkaThreadConversationShell } from './conversation-protocol-shells'
import {
  normalizeSubagentSummaryItem,
  type SubagentShellInput,
} from './conversation-protocol-subagent'

export interface ThreadShellInput {
  readonly id: string
  readonly liveRunId?: string | null
  readonly title?: string | null
  readonly name?: string | null
  readonly status?: string | null
  readonly outcome?: string | null
  readonly stopReason?: string | null
  readonly working?: boolean
  readonly error?: string | null
  readonly createdAt?: TimestampInput
  readonly updatedAt?: TimestampInput
  readonly finishedAt?: TimestampInput
  readonly issueId?: string | null
  readonly parentThreadId?: MikkaConversationId | null
  readonly parentRunId?: string | null
  readonly canReply?: boolean
  readonly readOnly?: boolean
  readonly harness?: string | null
  readonly model?: string | null
  readonly by?: string | null
  readonly dispatchedBy?: string | null
  readonly summary?: string | null
  readonly unread?: boolean
  readonly unreadCount?: number
  readonly pinned?: boolean
  readonly archived?: boolean
}

export function normalizeThreadShell(input: ThreadShellInput): MikkaThreadConversationShell {
  const id = threadConversationId(input.id)
  const liveRunId =
    input.liveRunId && isValidConversationRawId(input.liveRunId) ? input.liveRunId : input.id
  const readOnly = input.readOnly === true || input.canReply === false
  const canReply = !readOnly
  const createdAt = normalizeIsoTimestamp(input.createdAt)
  const finishedAt = normalizeIsoTimestamp(input.finishedAt)
  const updatedAt =
    normalizeIsoTimestamp(input.updatedAt) ?? finishedAt ?? createdAt ?? EPOCH_ISO
  const status = normalizeConversationStatus({
    status: input.status,
    outcome: input.outcome,
    stopReason: input.stopReason,
    working: input.working,
    error: input.error,
  })
  const unreadCount =
    input.unreadCount !== undefined
      ? normalizeCount(input.unreadCount)
      : input.unread === true
        ? 1
        : input.unread === false
          ? 0
          : undefined

  return {
    kind: 'thread',
    id,
    rawId: input.id,
    liveRunId,
    title: input.title?.trim() || input.name?.trim() || 'Thread',
    status,
    readOnly,
    canReply,
    canRetry: false,
    createdAt,
    updatedAt,
    finishedAt,
    issueId: input.issueId ?? null,
    parentThreadId: resolveParentThreadId(input),
    preview: input.summary ?? null,
    harness: input.harness ?? null,
    model: input.model ?? null,
    dispatchedBy: input.dispatchedBy ?? input.by ?? null,
    ...(unreadCount !== undefined ? { unreadCount } : {}),
    ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
  }
}

export interface ThreadStepInput {
  readonly id: string
  readonly name: string
  readonly detail?: string | null
  readonly failed?: boolean
  readonly kind?: string | null
  readonly status?: string | null
  readonly command?: string | null
  readonly output?: string | null
  readonly outputTruncated?: boolean
  readonly exitCode?: number | null
  readonly target?: string | null
  readonly scope?: string | null
  readonly ms?: number | null
}

export type ThreadRowInput =
  | {
      readonly kind: 'person'
      readonly id: string
      readonly text: string
      readonly author?: string | null
      readonly image?: string | null
      readonly mine?: boolean
      readonly at: TimestampInput
    }
  | {
      readonly kind: 'agent'
      readonly id: string
      readonly text: string
      readonly at: TimestampInput
    }
  | {
      readonly kind: 'steps'
      readonly id: string
      readonly count?: number
      readonly steps: readonly ThreadStepInput[]
      readonly at: TimestampInput
    }
  | {
      readonly kind: 'error'
      readonly id: string
      readonly text: string
      readonly at: TimestampInput
    }
  | {
      readonly kind: 'stages'
      readonly id: string
      readonly stages: ReadonlyArray<{ readonly stage: string; readonly ms: number; readonly ok: boolean }>
      readonly at: TimestampInput
    }
  | {
      readonly kind: 'computer'
      readonly id: string
      readonly botId: string
      readonly runId: string
      readonly task: string
      readonly at: TimestampInput
    }

export interface ThreadHistoryInput {
  readonly items: readonly ThreadRowInput[]
  readonly active?: boolean
  readonly working?: boolean
  readonly subagents?: readonly SubagentShellInput[]
  readonly approvals?: readonly ApprovalItemInput[]
  readonly questions?: readonly QuestionItemInput[]
  readonly nextBefore?: RawHistoryCursor
  readonly hasMore?: boolean
  readonly totalItems?: number | null
}

const TOOL_KIND_SET: ReadonlySet<string> = new Set(MIKKA_TOOL_KINDS)

function normalizeToolKind(value: string | null | undefined): MikkaToolKind {
  const lower = value?.trim().toLowerCase() ?? ''
  return TOOL_KIND_SET.has(lower) ? (lower as MikkaToolKind) : 'other'
}

function normalizeStepStatus(step: ThreadStepInput, runActive: boolean): MikkaToolStatus {
  const raw = step.status?.trim().toLowerCase() ?? ''
  if (raw === 'running') return runActive ? 'running' : 'cancelled'
  if (raw === 'failed' || raw === 'error' || step.failed === true) return 'failed'
  if (raw === 'cancelled' || raw === 'canceled') return 'cancelled'
  return 'completed'
}

function pushThreadSteps(
  items: MikkaProtocolItem[],
  conversationId: MikkaConversationId,
  rowId: string,
  steps: readonly ThreadStepInput[],
  runActive: boolean,
  createdAt: string,
  createdAtMs: number | null,
): void {
  for (const [index, step] of steps.entries()) {
    const status = normalizeStepStatus(step, runActive)
    const durationMs =
      typeof step.ms === 'number' && Number.isFinite(step.ms) && step.ms >= 0
        ? Math.round(step.ms)
        : null
    items.push({
      type: 'tool',
      id: `${rowId}:${step.id || index}`,
      conversationId,
      createdAt,
      startedAtMs: createdAtMs,
      completedAtMs:
        status === 'running'
          ? null
          : createdAtMs !== null && durationMs !== null
            ? createdAtMs + durationMs
            : createdAtMs,
      callId: step.id || `${rowId}:${index}`,
      name: step.name,
      kind: normalizeToolKind(step.kind),
      status,
      target: step.target ?? null,
      scope: step.scope ?? null,
      detail: step.detail ?? null,
      command: step.command ?? null,
      output: step.output ?? null,
      ...(step.outputTruncated === true ? { outputTruncated: true } : {}),
      exitCode: step.exitCode ?? null,
      durationMs,
    })
  }
}

function pushSingleThreadRow(
  items: MikkaProtocolItem[],
  conversationId: MikkaConversationId,
  row: ThreadRowInput,
  runActive: boolean,
): void {
  const createdAt = normalizeIsoTimestamp(row.at) ?? EPOCH_ISO
  const createdAtMs = toTimestampMs(createdAt)
  switch (row.kind) {
    case 'person': {
      const mine = row.mine !== false
      const authorName = row.author?.trim() || (mine ? 'You' : 'Member')
      items.push({
        type: 'message',
        id: row.id,
        conversationId,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        role: 'user',
        text: row.text,
        mine,
        ...(mine && !row.author
          ? {}
          : {
              speaker: {
                kind: 'person',
                id: row.author?.trim() || row.id,
                name: authorName,
                avatarUrl: row.image ?? null,
              },
            }),
      })
      return
    }
    case 'agent':
      items.push({
        type: 'message',
        id: row.id,
        conversationId,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        role: 'assistant',
        text: row.text,
        mine: false,
      })
      return
    case 'steps':
      pushThreadSteps(items, conversationId, row.id, row.steps, runActive, createdAt, createdAtMs)
      return
    case 'error':
      items.push({
        type: 'status_notice',
        id: row.id,
        conversationId,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        noticeKind: 'error',
        level: 'error',
        text: row.text,
      })
      return
    case 'stages': {
      const failed = row.stages.some((stage) => !stage.ok)
      const summary = row.stages.map((stage) => `${stage.stage} (${Math.round(stage.ms)}ms)`).join(' · ')
      items.push({
        type: 'status_notice',
        id: row.id,
        conversationId,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        noticeKind: 'stage',
        level: failed ? 'error' : 'info',
        text: summary,
        meta: { stages: row.stages },
      })
      return
    }
    case 'computer':
      items.push({
        type: 'status_notice',
        id: row.id,
        conversationId,
        createdAt,
        startedAtMs: createdAtMs,
        completedAtMs: createdAtMs,
        noticeKind: 'computer',
        level: 'info',
        text: row.task,
        meta: { botId: row.botId, runId: row.runId },
      })
  }
}

function projectThreadRows(
  conversationId: MikkaConversationId,
  input: ThreadHistoryInput,
): MikkaHistoryPage<MikkaProtocolItem> {
  const runActive = input.active === true || input.working === true
  const items: MikkaProtocolItem[] = []
  for (const row of input.items) {
    pushSingleThreadRow(items, conversationId, row, runActive)
  }

  const subagentItems: MikkaSubagentSummaryItem[] = (input.subagents ?? [])
    .map((subagent) => ({
      ...normalizeSubagentSummaryItem({
        ...subagent,
        parentThreadId: subagent.parentThreadId ?? conversationId,
      }),
      conversationId,
    }))
    .sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0))

  for (const child of subagentItems) {
    const childAt = child.startedAtMs ?? 0
    const insertIndex =
      childAt > 0
        ? items.findIndex(
            (entry) =>
              entry.type !== 'subagent_summary' &&
              (entry.startedAtMs ?? toTimestampMs(entry.createdAt) ?? 0) > childAt,
          )
        : -1
    items.splice(insertIndex === -1 ? items.length : insertIndex, 0, child)
  }
  for (const approval of input.approvals ?? []) {
    items.push(normalizeApprovalItem({ ...approval, conversationId }))
  }
  for (const question of input.questions ?? []) {
    items.push(normalizeQuestionItem({ ...question, conversationId }))
  }

  return normalizeHistoryPage({
    items,
    nextBefore: input.nextBefore,
    hasMore: input.hasMore,
    totalItems: input.totalItems,
  })
}

export function normalizeThreadHistoryPage(
  runId: string,
  input: ThreadHistoryInput,
): MikkaHistoryPage<MikkaProtocolItem> {
  return projectThreadRows(threadConversationId(runId), input)
}

export function normalizeSubagentHistoryPage(
  runId: string,
  input: ThreadHistoryInput,
): MikkaHistoryPage<MikkaProtocolItem> {
  return projectThreadRows(subagentConversationId(runId), input)
}
