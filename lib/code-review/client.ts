// The code review adapter (#1722, #1732): the only place that knows the review endpoints. It narrows every
// response to lib/code-review/contract.ts and maps a 403 with a known reason to a typed denial; anything else
// that is not the expected shape throws ReviewRequestError.
import { z } from 'zod'
import { taskReviewNativeChecksRef, taskReviewPullRef, taskReviewSendSubmission, type TaskReviewNativeChecksRef, type TaskReviewRef } from '@mikka/protocol/coding-workspace-review'
import { count, reason, summarySchema, fileReadSchema, readSchema, checksSchema, checkObservationSchema, nativeChecksSchema,
  sameNativeChecksReference, sameReviewReference } from './read-contract'
import { anyReviewSendReceipt, reviewSendStatus, sameSendReceipt, sameSendSource } from './send-contract'
import { withBasePath } from '@/lib/base-path'
import {
  type MergeResult,
  type NativeMergeResult,
  type NativeMergeSubmission,
  type NativeReviewChecks,
  type AnyReviewSendReceipt,
  type NativeReviewSendReceipt,
  type NativeReviewSubmission,
  type ReviewCheck,
  type ReviewDenial,
  type ReviewFileRead,
  type ReviewRead,
  type ReviewSendReceipt,
  type ReviewSubmission,
  type ReviewSummary,
  type SendToAgentResult,
} from './contract'

const task = (taskId: string) => `/api/tasks/${encodeURIComponent(taskId)}/review`

/** Task-scoped reads and actions documented in docs/coding-workspace-task-review-api.md. */
export const REVIEW_ENDPOINTS = {
  /** GET ?cursor=&commit= → { summary, diff } */
  review: task,
  /** GET → summary */
  summary: (taskId: string) => `${task(taskId)}/summary`,
  /** GET ?path= → { file (with patch), comments: sent comments on it } */
  file: (taskId: string) => `${task(taskId)}/file`,
  /** GET → [{ id, name, status, logExcerpt }] */
  checks: (taskId: string) => `${task(taskId)}/checks`,
  /** POST { reviewRef, comments, note?, attachedChecks, idempotencyKey } → durable send receipt or an authority refusal. */
  send: (taskId: string) => `${task(taskId)}/send`,
  /** POST an exact review target and intent → durable receipt, check gate, or permission denial. */
  merge: (taskId: string) => `${task(taskId)}/merge`,
} as const

/** A review response that was not what the contract says: a failed request, or a body of the wrong shape. */
export class ReviewRequestError extends Error {
  constructor(readonly status: number, readonly body: unknown, options?: ErrorOptions) {
    super(`Review request failed: HTTP ${status}`, options)
    this.name = 'ReviewRequestError'
  }
}

function requireReference(requested: TaskReviewRef, returned: TaskReviewRef | null | undefined, reply: Reply) {
  if (!sameReviewReference(requested, returned))
    throw new ReviewRequestError(reply.status, reply.body, { cause: new Error('Review reference changed') })
}

const mergedSchema = z.object({ merged: z.literal(true) })
// Error bodies carry their code in `error` (both clients read it); a 403 repeats it as `reason`.
const confirmSchema = z.object({ error: z.literal('needs_confirm'), failing: count })
const deniedSchema = z.object({ error: reason, reason: reason.optional(), message: z.string().optional() })

type Reply = { status: number; body: unknown }

async function request(path: string, init?: { method?: 'GET' | 'POST'; json?: unknown }): Promise<Reply> {
  const response = await fetch(withBasePath(path), {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: init?.json === undefined ? undefined : { 'content-type': 'application/json' },
    body: init?.json === undefined ? undefined : JSON.stringify(init.json),
  })
  const body = response.status === 204 ? null : await response.json().catch(() => null)
  return { status: response.status, body }
}

function parse<T>(schema: z.ZodType<T>, reply: Reply): T {
  if (reply.status < 200 || reply.status >= 300) throw new ReviewRequestError(reply.status, reply.body)
  const parsed = schema.safeParse(reply.body)
  if (!parsed.success) throw new ReviewRequestError(reply.status, reply.body, { cause: parsed.error })
  return parsed.data
}

/** A 403 that names a known reason is a denial (R11); any other 403 is an error. */
function reviewDenial(reply: Reply): ReviewDenial | null {
  if (reply.status !== 403) return null
  const parsed = deniedSchema.safeParse(reply.body)
  return parsed.success ? { kind: 'denied', reason: parsed.data.error, message: parsed.data.message ?? null } : null
}

function query(path: string, params: Record<string, string | undefined>) {
  const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]))
  const text = search.toString()
  return text ? `${path}?${text}` : path
}

/** The summary line's data (R0, R0b, R6), with this viewer's permissions. */
export async function getReviewSummary(taskId: string): Promise<ReviewSummary | null> {
  return parse(summarySchema.nullable(), await request(REVIEW_ENDPOINTS.summary(taskId)))
}

/** The review page: the summary and the whole PR's diff, a page of files at a time; `commit` is 按提交筛选. */
export async function getReviewDiff(taskId: string, options: { cursor?: string; commit?: string; reference?: TaskReviewRef } = {}): Promise<ReviewRead | null> {
  const reply = await request(query(REVIEW_ENDPOINTS.review(taskId), { cursor: options.cursor, commit: options.commit, ...options.reference }))
  const read = parse(readSchema.nullable(), reply)
  // A filtered commit gets a new revision. A requested page of the same source must keep its exact identity.
  if (options.reference && !options.commit) requireReference(options.reference, read?.diff.reviewRef, reply)
  return read
}

/** One file's patch, for a file paged out or too large to load with the rest (R12 「按文件加载」). */
export async function getReviewFile(taskId: string, path: string, reference?: TaskReviewRef): Promise<ReviewFileRead> {
  const reply = await request(query(REVIEW_ENDPOINTS.file(taskId), { path, ...reference }))
  const read = parse(fileReadSchema, reply)
  if (reference) {
    requireReference(reference, read.reviewRef, reply)
    if (read.file.path !== path) throw new ReviewRequestError(reply.status, reply.body)
  }
  return read
}

/** The checks behind the check summary (R1b). */
export async function getReviewChecks(taskId: string, reference?: TaskReviewRef): Promise<ReviewCheck[]> {
  const reply = await request(query(REVIEW_ENDPOINTS.checks(taskId), { ...reference }))
  if (!reference) return parse(checksSchema, reply)
  const observation = parse(checkObservationSchema, reply)
  requireReference(reference, observation.reviewRef, reply)
  return observation.checks
}

/** Current PR checks are read-only. The returned ids cannot attach archived
 * evidence to a message and this adapter never silently refetches another HEAD. */
export async function getNativeReviewChecks(taskId: string, reference: TaskReviewNativeChecksRef): Promise<NativeReviewChecks> {
  const locator = taskReviewNativeChecksRef.safeParse(reference)
  if (!locator.success) throw new ReviewRequestError(400, { error: 'workspace_invalid_request' })
  const reply = await request(query(REVIEW_ENDPOINTS.checks(taskId), { nativeRef: JSON.stringify(locator.data) }))
  if (reply.status !== 200) throw new ReviewRequestError(reply.status, reply.body)
  const observation = parse(nativeChecksSchema, reply)
  if (!sameNativeChecksReference(locator.data, observation.nativeRef)) throw new ReviewRequestError(reply.status, reply.body)
  return observation
}

/** 发给 Agent. Local comment ids stay on this device; the server gets path, line, side and body. */
/** previousReceipt is the caller's already validated receipt for this Task and
 * frozen submission. It checks returned identities, not server CAS or key
 * ownership; it is never transmitted and never triggers an automatic retry. */
export function sendToAgent(taskId: string, submission: ReviewSubmission, previousReceipt?: ReviewSendReceipt): Promise<SendToAgentResult>
export function sendToAgent(taskId: string, submission: NativeReviewSubmission, previousReceipt?: NativeReviewSendReceipt): Promise<SendToAgentResult<NativeReviewSendReceipt>>
export async function sendToAgent(taskId: string, submission: ReviewSubmission | NativeReviewSubmission,
  previousReceipt?: AnyReviewSendReceipt): Promise<SendToAgentResult<AnyReviewSendReceipt>> {
  const input = taskReviewSendSubmission.parse({ ...submission,
    comments: submission.comments.map(({ id: _localId, ...comment }) => comment),
  })
  const previous = previousReceipt === undefined ? undefined : anyReviewSendReceipt.parse(previousReceipt)
  if (previous && !sameSendSource(input, previous)) throw new TypeError('Previous feedback source changed')
  const reply = await request(REVIEW_ENDPOINTS.send(taskId), {
    method: 'POST', json: input,
  })
  const denied = reviewDenial(reply)
  const body = reply.body
  const hasReceipt = body !== null && typeof body === 'object'
    && ['submissionId', 'reviewRef', 'nativeRef', 'sourceVersion', 'state', 'agent', 'github', 'messageId', 'attempt'].some(key => key in body)
  if (denied && !hasReceipt) return denied
  const parsed = anyReviewSendReceipt.safeParse(reply.body)
  if (!parsed.success) throw new ReviewRequestError(reply.status, reply.body, { cause: parsed.error })
  const receipt = parsed.data
  if (!sameSendSource(input, receipt)) throw new ReviewRequestError(reply.status, reply.body, { cause: new Error('Feedback source changed') })
  if (reply.status !== reviewSendStatus(receipt) || (previous && !sameSendReceipt(previous, receipt)))
    throw new ReviewRequestError(reply.status, reply.body, { cause: new Error('Feedback receipt changed or contradicts its HTTP status') })
  if (denied) return { ...denied, receipt }
  if (receipt.state === 'sent') return { kind: 'sent', messageId: receipt.messageId, attempt: receipt.attempt, receipt }
  return { kind: receipt.state, receipt }
}

/** 批准合并. Without `confirm`, failing checks come back as needs_confirm (R7); with it, the merge goes ahead. */
export async function mergeReview(taskId: string, options: { confirm: boolean }): Promise<MergeResult> {
  const reply = await request(REVIEW_ENDPOINTS.merge(taskId), { method: 'POST', json: { confirmFailedChecks: options.confirm } })
  const denied = reviewDenial(reply)
  if (denied) return denied
  if (reply.status === 409) {
    const parsed = confirmSchema.safeParse(reply.body)
    if (!parsed.success) throw new ReviewRequestError(reply.status, reply.body, { cause: parsed.error })
    return { kind: 'needs_confirm', failing: parsed.data.failing }
  }
  parse(mergedSchema, reply)
  return { kind: 'merged' }
}

const nativeTarget = summarySchema.shape.nativeMergeTarget.unwrap().unwrap()
const nativeSubmission = nativeTarget.extend({
  binding: nativeTarget.shape.binding.strict(),
  idempotencyKey: z.string().min(1).max(200), confirmFailedChecks: z.boolean(),
  confirmedChecksFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().refine(value => value.confirmFailedChecks === Boolean(value.confirmedChecksFingerprint))
const mergeSha = nativeTarget.shape.expectedHeadSha
const nativeReceipt = z.object({
  state: z.enum(['merged', 'pending', 'rejected', 'merged_elsewhere']),
  mergeId: z.uuid(), pullRef: taskReviewPullRef, expectedHeadSha: mergeSha,
  actualHeadSha: mergeSha.nullable(), mergeCommitSha: mergeSha.nullable(), pullRequestUrl: z.url(),
  merged: z.boolean(), reviewedHeadMerged: z.boolean(), error: z.string().min(1).optional(),
}).refine(value => value.merged === (value.state === 'merged' || value.state === 'merged_elsewhere')
  && value.reviewedHeadMerged === (value.state === 'merged')
  && (value.state !== 'merged' || value.actualHeadSha === value.expectedHeadSha)
  && (value.state !== 'merged_elsewhere' || value.actualHeadSha !== value.expectedHeadSha))
const newIntent = { newIntentRequired: z.boolean().optional() }
const nativeGate = z.discriminatedUnion('state', [
  nativeTarget.extend({ state: z.literal('needs_confirm'), error: z.literal('needs_confirm'),
    failing: z.number().int().positive(), checksFingerprint: z.string().regex(/^[a-f0-9]{64}$/), ...newIntent }),
  z.object({ state: z.literal('checks_pending'), error: z.literal('workspace_review_unavailable'),
    pullRef: taskReviewPullRef, expectedHeadSha: mergeSha,
    checks: z.object({ failed: count, passed: count, pending: z.number().int().positive(), neutral: count, total: count }),
    checksFingerprint: z.string().regex(/^[a-f0-9]{64}$/), ...newIntent }),
  z.object({ state: z.literal('checks_changed'), error: z.literal('workspace_snapshot_outdated'), pullRef: taskReviewPullRef, ...newIntent }),
])

/** Submit the exact native target. This adapter never refreshes approval,
 * chooses a new key, retries a write, or interprets a pending receipt as merged. */
export async function mergeNativeReview(taskId: string, submission: NativeMergeSubmission): Promise<NativeMergeResult> {
  const intent = nativeSubmission.parse(submission)
  if (intent.binding.issueId !== taskId) throw new TypeError('Native merge target belongs to another Task')
  const reply = await request(REVIEW_ENDPOINTS.merge(taskId), { method: 'POST', json: intent })
  const requireTarget = (value: { pullRef: z.infer<typeof taskReviewPullRef>; expectedHeadSha?: string;
    binding?: z.infer<typeof nativeTarget>['binding'] }) => {
    if (JSON.stringify(value.pullRef) !== JSON.stringify(intent.pullRef)
      || (value.expectedHeadSha !== undefined && value.expectedHeadSha !== intent.expectedHeadSha)
      || (value.binding && JSON.stringify(value.binding) !== JSON.stringify(intent.binding)))
      throw new ReviewRequestError(reply.status, reply.body, { cause: new Error('Native merge target changed') })
  }
  const denied = reviewDenial(reply)
  const receipt = nativeReceipt.safeParse(reply.body)
  if (receipt.success) {
    const value = receipt.data
    requireTarget(value)
    if (denied && value.state === 'rejected') return { ...denied, receipt: value }
    const status = value.state === 'merged' ? 200 : value.state === 'pending' ? 202 : 409
    if (reply.status !== status) throw new ReviewRequestError(reply.status, reply.body)
    return { kind: value.state, receipt: value }
  }
  // A plain permission refusal has no receipt. A malformed claimed receipt
  // must not be silently reduced to a generic denial and lose its identity.
  if (denied && !Object.hasOwn(reply.body as object, 'state') && !Object.hasOwn(reply.body as object, 'mergeId')) return denied
  if (reply.status === 409) {
    const gate = nativeGate.safeParse(reply.body)
    if (gate.success) {
      requireTarget(gate.data)
      switch (gate.data.state) {
        case 'needs_confirm': {
          const { state, error: _error, ...value } = gate.data
          return { kind: state, ...value }
        }
        case 'checks_pending': {
          const { state, error: _error, ...value } = gate.data
          return { kind: state, ...value }
        }
        case 'checks_changed': {
          const { state, error: _error, ...value } = gate.data
          return { kind: state, ...value }
        }
      }
    }
    throw new ReviewRequestError(reply.status, reply.body, { cause: gate.error })
  }
  throw new ReviewRequestError(reply.status, reply.body, { cause: receipt.error })
}
