import { z } from 'zod'

/**
 * Canonical Thread unread count & read-cursor contract (Mikka #4075).
 *
 * Scoped strictly to `(workspaceId, threadId, viewerId)`:
 * - Monotonic `lastReadSeq` advancement (never regresses backwards on out-of-order replays).
 * - Push-only live updates (`pollingAllowed: false`).
 * - Zero internal `Run` leakage (`.strict()` rejects `runId` / `rootRunId` / `projectId`).
 */
export const THREAD_READ_RECEIPT_KEY_PREFIX = 'thread_read_receipt:v1:'

const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const scopeIdSchema = z.string().trim().regex(SAFE_SCOPE_ID_RE)
const nonNegativeSeqSchema = z.number().int().nonnegative()

export const readReceiptScopeSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
  viewerId: scopeIdSchema,
}).strict()

export type ReadReceiptScope = z.infer<typeof readReceiptScopeSchema>

export const readCursorStateSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
  viewerId: scopeIdSchema,
  lastReadSeq: nonNegativeSeqSchema,
  updatedAtMs: z.number().int().nonnegative(),
}).strict()

export type ReadCursorState = z.infer<typeof readCursorStateSchema>

export const readCursorAdvanceInputSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
  viewerId: scopeIdSchema,
  requestedReadSeq: nonNegativeSeqSchema,
  latestThreadSeq: nonNegativeSeqSchema,
  nowMs: z.number().int().nonnegative(),
  clampToLatestSeq: z.boolean().default(false),
}).strict()

export type ReadCursorAdvanceInput = z.input<typeof readCursorAdvanceInputSchema>

export type ReadCursorAdvanceResult =
  | {
      readonly ok: true
      readonly status: 'advanced' | 'unchanged_monotonic'
      readonly cursor: ReadCursorState
      readonly transport: 'live_push'
      readonly pollingAllowed: false
      readonly exposesRun: false
    }
  | {
      readonly ok: false
      readonly code: 'invalid_input' | 'cross_scope_rejected' | 'seq_ahead_of_thread_head'
      readonly reason: string
      readonly cursor: ReadCursorState | null
    }

export interface CountableThreadMessage {
  readonly seq: number
  readonly authorId: string
  readonly hidden?: boolean
  readonly mentionsViewer?: boolean
}

export interface ThreadUnreadProjection {
  readonly receiptKey: string
  readonly workspaceId: string
  readonly threadId: string
  readonly viewerId: string
  readonly lastReadSeq: number
  readonly latestThreadSeq: number
  readonly unreadCount: number
  readonly firstUnreadSeq: number | null
  readonly hasUnreadMentions: boolean
  readonly transport: 'live_push'
  readonly pollingAllowed: false
  readonly exposesRun: false
}

export interface WorkspaceThreadUnreadSummaryItem {
  readonly workspaceId: string
  readonly threadId: string
  readonly archived?: boolean
  readonly unreadCount: number
  readonly hasUnreadMentions: boolean
}

export interface WorkspaceUnreadSummary {
  readonly workspaceId: string
  readonly totalUnreadThreads: number
  readonly totalUnreadMessages: number
  readonly unreadMentionThreads: number
}

/**
 * Build a delimiter-safe live key for `(workspaceId, threadId, viewerId)`.
 * Returns `null` when any scope identifier is empty or contains unsafe characters.
 */
export function buildReadReceiptKey(scope: ReadReceiptScope): string | null {
  const parsed = readReceiptScopeSchema.safeParse(scope)
  if (!parsed.success) return null
  return `${THREAD_READ_RECEIPT_KEY_PREFIX}${parsed.data.workspaceId}:${parsed.data.threadId}:${parsed.data.viewerId}`
}

/**
 * Monotonically advance a viewer's `lastReadSeq` cursor for a Thread.
 * Fails closed on invalid input, cross-scope mismatches, or cursors ahead of
 * `latestThreadSeq` (unless `clampToLatestSeq: true`). Out-of-order replays with
 * `requestedReadSeq <= current.lastReadSeq` are idempotent no-ops.
 */
export function advanceReadCursor(
  current: ReadCursorState | null | undefined,
  rawInput: unknown,
): ReadCursorAdvanceResult {
  const parsed = readCursorAdvanceInputSchema.safeParse(rawInput)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      reason: 'Read cursor advance input failed schema validation or contained forbidden fields.',
      cursor: current ?? null,
    }
  }

  const input = parsed.data
  if (
    current
    && (current.workspaceId !== input.workspaceId
      || current.threadId !== input.threadId
      || current.viewerId !== input.viewerId)
  ) {
    return {
      ok: false,
      code: 'cross_scope_rejected',
      reason: 'Read cursor scope (workspaceId, threadId, viewerId) does not match existing cursor.',
      cursor: current,
    }
  }

  if (input.requestedReadSeq > input.latestThreadSeq && !input.clampToLatestSeq) {
    return {
      ok: false,
      code: 'seq_ahead_of_thread_head',
      reason: `requestedReadSeq (${input.requestedReadSeq}) exceeds latestThreadSeq (${input.latestThreadSeq}).`,
      cursor: current ?? null,
    }
  }

  const targetSeq = Math.min(input.requestedReadSeq, input.latestThreadSeq)
  const previousSeq = current?.lastReadSeq ?? 0

  if (current && targetSeq <= previousSeq) {
    return {
      ok: true,
      status: 'unchanged_monotonic',
      cursor: current,
      transport: 'live_push',
      pollingAllowed: false,
      exposesRun: false,
    }
  }

  return {
    ok: true,
    status: 'advanced',
    cursor: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      viewerId: input.viewerId,
      lastReadSeq: Math.max(previousSeq, targetSeq),
      updatedAtMs: input.nowMs,
    },
    transport: 'live_push',
    pollingAllowed: false,
    exposesRun: false,
  }
}

/**
 * Project unread count, first unread divider position, and mention flag for a
 * viewer on one Thread. Excludes hidden rows and messages authored by `viewerId`.
 */
export function projectThreadUnreadState(
  scope: ReadReceiptScope,
  lastReadSeq: number,
  messages: readonly CountableThreadMessage[],
): ThreadUnreadProjection {
  const receiptKey = buildReadReceiptKey(scope) ?? `${THREAD_READ_RECEIPT_KEY_PREFIX}invalid`
  const safeCursor = Math.max(0, Math.floor(lastReadSeq))
  let latestThreadSeq = 0
  let unreadCount = 0
  let firstUnreadSeq: number | null = null
  let hasUnreadMentions = false

  for (const msg of messages) {
    if (msg.seq > latestThreadSeq) latestThreadSeq = msg.seq
    if (msg.hidden === true) continue
    if (msg.seq <= safeCursor) continue
    if (msg.authorId === scope.viewerId) continue
    unreadCount += 1
    if (firstUnreadSeq === null || msg.seq < firstUnreadSeq) {
      firstUnreadSeq = msg.seq
    }
    if (msg.mentionsViewer === true) hasUnreadMentions = true
  }

  return {
    receiptKey,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    viewerId: scope.viewerId,
    lastReadSeq: safeCursor,
    latestThreadSeq,
    unreadCount,
    firstUnreadSeq,
    hasUnreadMentions,
    transport: 'live_push',
    pollingAllowed: false,
    exposesRun: false,
  }
}

/**
 * Aggregate unread Thread badges for a single workspace, ignoring cross-workspace
 * items and archived Threads by default.
 */
export function summarizeWorkspaceUnreadCounts(
  workspaceId: string,
  items: readonly WorkspaceThreadUnreadSummaryItem[],
  options?: { includeArchived?: boolean },
): WorkspaceUnreadSummary {
  let totalUnreadThreads = 0
  let totalUnreadMessages = 0
  let unreadMentionThreads = 0

  for (const item of items) {
    if (item.workspaceId !== workspaceId) continue
    if (item.archived === true && options?.includeArchived !== true) continue
    if (item.unreadCount <= 0) continue
    totalUnreadThreads += 1
    totalUnreadMessages += item.unreadCount
    if (item.hasUnreadMentions) unreadMentionThreads += 1
  }

  return {
    workspaceId,
    totalUnreadThreads,
    totalUnreadMessages,
    unreadMentionThreads,
  }
}
