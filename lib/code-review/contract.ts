import type { ReviewBatchReceipt, TaskReviewNativeChecksRef, TaskReviewNativeRef, TaskReviewPullRef, TaskReviewRef } from '@mikka/protocol/coding-workspace-review'

// The code review contract (#1722 backend, #1732 UI; decision 2026-11-08 「审阅」).
// One set of types for the web, the hosted layer and iOS: every field ties to an
// acceptance line, quoted in its comment. Only lib/code-review/client.ts knows
// the endpoints; the hooks in hooks/code-review/ and the slots read these types.

/** A pull request's review state (R0, R8). `changes_requested` follows 发给 Agent (GitHub request-changes). */
export type ReviewPullRequestState = 'open' | 'changes_requested' | 'approved' | 'merged' | 'closed'

/** Why the server refused an action (R11), and why a permission below is false. */
export type ReviewDenialReason =
  /** 「只有任务负责人可以合并」 */
  | 'not_owner_merge'
  /** 「只有任务负责人可以发给 Agent」 */
  | 'not_owner_send'
  /** 「只有任务负责人可以用终端」 */
  | 'not_owner_terminal'
  /** GitHub refused the merge: "clear failure reason if GitHub permission is insufficient". */
  | 'github_permission'
  | 'review_unavailable'

export const REVIEW_DENIAL_REASONS = ['not_owner_merge', 'not_owner_send', 'not_owner_terminal', 'github_permission', 'review_unavailable'] as const satisfies readonly ReviewDenialReason[]

/** What this viewer may do on the review page; a teammate sees the actions disabled with the reason (R11). */
export type ReviewPermissions = {
  canMerge: boolean
  canSend: boolean
  canTerminal: boolean
  /** Set for each action that is false. */
  reasons: { merge?: ReviewDenialReason; send?: ReviewDenialReason; terminal?: ReviewDenialReason }
}

/**
 * The one summary line (R0, R0b, R6): 「PR #1471 · 3 个文件 +42 −7 · ⚠ 1 项检查失败」, or while the agent runs
 * with no PR 「3 个文件 +42 −7 · 运行中」. "PR number + state (nullable), changed file count, +/− lines, checks
 * summary, running flag. Updates via the existing live push, no polling."
 */
export type ReviewSummary = {
  /** The task (issue) id. */
  taskId: string
  /** Null before a PR exists (R6). */
  pr: { number: number; state: ReviewPullRequestState; url: string; observedAt?: string;
    headSha?: string; mergeable?: boolean | null; draft?: boolean } | null
  reviewRef?: TaskReviewRef | null
  countsKnown?: boolean
  reclaimed?: boolean
  mergeTarget?: { reviewRef: TaskReviewRef; binding: { taskId: string; issueId: string; attemptId: string; candidateId: string; revision: number }; expectedHeadSha: string } | null
  /** Additive native writer capability; legacy mergeTarget/permissions remain
   * snapshot-bound until their consumers migrate. Null means no native intent. */
  nativeMergeTarget?: { pullRef: TaskReviewPullRef; binding: { taskId: string; issueId: string; attemptId: string; candidateId: string; revision: number }; expectedHeadSha: string } | null
  /** Read-only native checks locator; it grants no merge or attachment authority. */
  nativeChecksRef?: TaskReviewNativeChecksRef | null
  files: number | null
  additions: number | null
  deletions: number | null
  checks: { failed: number; passed: number; pending: number; neutral?: number; total?: number; sha?: string; observedAt?: string; fingerprint?: string } | null
  /** The agent is running on the task (R6 「运行中」). */
  running: boolean
  /** Shown in ⋯ and tooltips, never on the bar (R-91). */
  branch?: string
  permissions: ReviewPermissions
  /** The live channel this read belongs to, as other reads carry it; the hooks subscribe to it. */
  live?: { workspaceId: string }
}

/**
 * Where the diff came from (R12): "machine workspace while running; after reclaim, latest checkpoint diff, then
 * PR diff. Always return actual source + time" — 「机器已回收，显示的是最后一次检查点 / PR 的改动」.
 */
export type ReviewDiffSource = {
  kind: 'machine' | 'checkpoint' | 'commit' | 'pr'
  stale?: boolean
  /** ISO time of the source. */
  at: string
  /** The machine was reclaimed, so this is a fallback. */
  reclaimed: boolean
}

export type ReviewFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'unavailable'

/** One changed file in the middle column, `+N −M`, with 「已看」 (R1). */
export type ReviewFile = {
  path: string
  /** The old path of a renamed file. */
  previousPath?: string
  status: ReviewFileStatus
  additions: number | null
  deletions: number | null
  countsKnown?: boolean
  fileVersion?: string
  format?: 'unloaded' | 'text' | 'binary' | 'too_large' | 'unavailable'
  /** Marked as viewed by this viewer. */
  viewed?: boolean
  /** The file's unified diff (lib/thread-changes.ts parses it). Null when paged or too large: fetch it per file (R12 「按文件加载」). */
  patch: string | null
  /** Too large to load with the rest (R12). */
  tooLarge?: boolean
  /** Comments already sent on this file, for the file list (「2 条评论」). Their text comes with the file (ReviewFileRead). */
  comments: number
}

/** The whole PR's final diff, base…head (decision 3); no per-attempt switch. 按提交筛选 passes a commit. */
export type ReviewDiff = {
  source: ReviewDiffSource
  /** Pushed live while the agent runs and no PR exists (R6 「实时」). */
  live: boolean
  reviewRef?: TaskReviewRef | null
  boardRevision?: number | null
  availability?: 'available' | 'empty' | 'unavailable'
  reason?: string | null
  base: string | null
  head: string | null
  files: ReviewFile[]
  /** "Explicit empty state" (R12 no changes). */
  empty: boolean
  /** More files to page in ("large changes paged per file"). */
  nextCursor?: string
}

/** GET …/review: what the review page opens with. */
export type ReviewRead = { summary: ReviewSummary; diff: ReviewDiff }

/** A comment already sent to the agent, drawn inline under its line (R3, R8). */
export type ReviewSentComment = { id: string; path: string; line: number; side: ReviewCommentSide; body: string; author: string; sentAt: string }

/** GET …/review/file?path=: one file with its patch and the comments already sent on it, per file so a big PR does not send them all up front. */
export type ReviewFileRead = { reviewRef?: TaskReviewRef; file: ReviewFile; comments: ReviewSentComment[]; nextCommentsCursor?: string }

/** Which side of a diff line a comment is on: the old file (deleted line) or the new one. */
export type ReviewCommentSide = 'old' | 'new'

/** One check in the expanded check summary (R1b). The excerpt carries no secrets. */
export type ReviewCheck = {
  /** Stable id; two checks in different workflows may share a name. 附到评论 uses it. */
  id: string
  name: string
  status: 'failed' | 'passed' | 'pending' | 'neutral'
  logExcerpt?: string
  /** Native GitHub check page, verified against the current repository/check. */
  logUrl?: string
}

/** Fresh native checks do not create the immutable evidence required by send.
 * Their distinct ids must never be submitted as legacy attachedChecks. */
export type NativeReviewChecks = {
  state: 'complete'
  readOnly: true
  nativeRef: TaskReviewNativeChecksRef
  headSha: string
  observedAt: string
  fingerprint: string
  counts: { total: number; failed: number; passed: number; pending: number; neutral: number }
  checks: (ReviewCheck & { nativeId: string; kind: 'check_run' | 'commit_status'; nameTruncated: boolean;
    conclusion: string | null; logExcerpt: string; logTruncated: boolean })[]
}

/** Task-scoped locators; native resource endpoints enforce their own access. */
export type ReviewResources = {
  taskId: string
  workspace: { runId: string; repoId: string; workspaceId: string } | null
  run: { id: string; threadId: string; status: string } | null
  previewUrl: string | null
  interactiveTerminalAvailable: boolean
  live: { workspaceId: string }
}


/** A pending line comment, held on this device until 发给 Agent (编辑 / 删除 on hover). `id` is local. */
export type ReviewComment = { id: string; path: string; line: number; side: ReviewCommentSide; body: string }

/**
 * 发给 Agent, the only submit: "batch of line comments (may be empty) + optional note + attached failing checks.
 * Idempotent (double click doesn't double send)". It becomes 「你：N 条评论」 in the task's conversation.
 */
export type ReviewSubmission = {
  /** The immutable source retained with this draft, never a fresh HEAD lookup. */
  reviewRef: TaskReviewRef
  comments: ReviewComment[]
  note?: string
  /** Check IDs from the frozen review; never client-supplied log text. */
  attachedChecks: string[]
  /** One per batch; a retry of the same batch reuses it. */
  idempotencyKey: string
}
export type NativeReviewSubmission = Omit<ReviewSubmission, 'reviewRef'> & { nativeRef: TaskReviewNativeRef; sourceVersion: string }

export type ReviewDenial = { kind: 'denied'; reason: ReviewDenialReason; message: string | null }

/** The canonical parent and child receipts may predate this request's key:
 * equivalent submissions reuse an existing durable delivery plan. */
type SendReceiptFields = {
  submissionId: string
  agent: ReviewBatchReceipt
  github: ReviewBatchReceipt | null
  error?: string
  reason?: 'github_permission'
}
type SendReceiptState = (
  | { state: 'sent'; messageId: string; attempt: number }
  | { state: 'pending' | 'partial' | 'rejected' | 'blocked'; messageId?: never; attempt?: never }
)
export type ReviewSendReceipt = SendReceiptFields & { reviewRef: TaskReviewRef } & SendReceiptState
export type NativeReviewSendReceipt = SendReceiptFields & { nativeRef: TaskReviewNativeRef; sourceVersion: string; github: ReviewBatchReceipt } & SendReceiptState
export type AnyReviewSendReceipt = ReviewSendReceipt | NativeReviewSendReceipt

/** Only accepted required deliveries become sent. Every durable outcome keeps
 * its full receipt, including a GitHub permission refusal after preparation. */
export type SendToAgentResult<Receipt extends AnyReviewSendReceipt = ReviewSendReceipt> =
  | { kind: 'sent'; messageId: string; attempt: number; receipt: Receipt & { state: 'sent' } }
  | { kind: 'pending' | 'partial' | 'rejected' | 'blocked'; receipt: Receipt }
  | (ReviewDenial & { receipt?: Receipt })

/** 批准合并: with failing checks the server asks first (R7 「还有 1 项检查失败，确定合并？」); then R8 已合并. */
export type MergeResult = { kind: 'needs_confirm'; failing: number } | { kind: 'merged' } | ReviewDenial

/** One explicit approval of a native target. Retrying keeps every field,
 * including the key; confirming failed checks creates a new intent/key. */
export type NativeMergeSubmission = NonNullable<ReviewSummary['nativeMergeTarget']> & { idempotencyKey: string } & (
  { confirmFailedChecks: false; confirmedChecksFingerprint?: never }
  | { confirmFailedChecks: true; confirmedChecksFingerprint: string }
)

/** The existing durable Factory receipt, including outcomes that did not merge
 * this approval's HEAD. A successful HTTP transport alone is not completion. */
export type NativeMergeReceipt = {
  state: 'merged' | 'pending' | 'rejected' | 'merged_elsewhere'
  mergeId: string
  pullRef: TaskReviewPullRef
  expectedHeadSha: string
  actualHeadSha: string | null
  mergeCommitSha: string | null
  pullRequestUrl: string
  merged: boolean
  reviewedHeadMerged: boolean
  error?: string
}

export type NativeMergeResult =
  | { kind: NativeMergeReceipt['state']; receipt: NativeMergeReceipt }
  | ({ kind: 'needs_confirm'; failing: number; checksFingerprint: string; newIntentRequired?: boolean }
    & NonNullable<ReviewSummary['nativeMergeTarget']>)
  | { kind: 'checks_pending'; pullRef: TaskReviewPullRef; expectedHeadSha: string; checksFingerprint: string;
    checks: { failed: number; passed: number; pending: number; neutral: number; total: number }; newIntentRequired?: boolean }
  | { kind: 'checks_changed'; pullRef: TaskReviewPullRef; newIntentRequired?: boolean }
  | (ReviewDenial & { receipt?: NativeMergeReceipt })

/**
 * The review page's terminal (R5, #1723/#1733), one shell on the task's machine. GET …/review/terminal streams it as
 * server-sent events: `output` with `{ text }`, then `ended` with `{ exitCode }` when the shell exits or the machine
 * goes. Planned; confirm against the backend before it lands.
 */
export type ReviewTerminalEvent = { type: 'output'; text: string } | { type: 'ended'; exitCode: number | null }

/**
 * Why the terminal did not open: the server has no terminal (404), the viewer may not use it (403, R11), or the machine
 * was reclaimed (409).
 */
export type ReviewTerminalRefusal = 'no_endpoint' | 'denied' | 'reclaimed'

/**
 * The task's dev preview (R10a, R10b; #1724, #1733): GET …/review/preview. With a dev server running on the task's
 * machine, its address for the browser column; without one, R10a 「没有运行中的开发服务器」. Planned; a server without
 * the endpoint (404) reads as no dev server. Starting one (启动预览) needs POST …/review/preview/start, not planned yet.
 */
export type ReviewPreview = { running: true; url: string } | { running: false }
