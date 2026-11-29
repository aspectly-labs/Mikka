import { z } from 'zod'
import { diffSnapshot, reviewedFileChange, taskReviewNativeChecksRef, taskReviewPullRef, taskReviewRef,
  type TaskReviewNativeChecksRef, type TaskReviewRef } from '@mikka/protocol/coding-workspace-review'
import { REVIEW_DENIAL_REASONS, type NativeReviewChecks, type ReviewCheck, type ReviewDiff, type ReviewFile, type ReviewFileRead, type ReviewRead, type ReviewSummary } from './contract'

export { taskReviewRef }

export const count = z.number().int().nonnegative()
export const reason = z.enum(REVIEW_DENIAL_REASONS)

export const summarySchema = z.object({
  taskId: z.string().min(1),
  pr: z.object({ number: z.number().int().positive(), state: z.enum(['open', 'changes_requested', 'approved', 'merged', 'closed']), url: z.string().url(), observedAt: z.iso.datetime().optional(),
    headSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional(), mergeable: z.boolean().nullable().optional(), draft: z.boolean().optional() }).nullable(),
  reviewRef: taskReviewRef.nullable().optional(),
  countsKnown: z.boolean().optional(),
  reclaimed: z.boolean().optional(),
  mergeTarget: z.object({
    reviewRef: taskReviewRef,
    binding: z.object({ taskId: z.string().min(1), issueId: z.string().min(1), attemptId: z.string().min(1), revision: count, candidateId: z.string().min(1) }),
    expectedHeadSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  }).nullable().optional(),
  nativeMergeTarget: z.object({
    pullRef: taskReviewPullRef,
    binding: z.object({ taskId: z.string().min(1), issueId: z.string().min(1), attemptId: z.string().min(1), revision: count, candidateId: z.string().min(1) }),
    expectedHeadSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  }).nullable().optional(),
  nativeChecksRef: taskReviewNativeChecksRef.nullable().optional(),
  files: count.nullable(),
  additions: count.nullable(),
  deletions: count.nullable(),
  checks: z.object({ failed: count, passed: count, pending: count, total: count.optional(), neutral: count.optional(), sha: z.string().optional(), observedAt: z.iso.datetime().optional(), fingerprint: z.string().optional() }).nullable(),
  running: z.boolean(),
  branch: z.string().min(1).optional(),
  permissions: z.object({
    canMerge: z.boolean(),
    canSend: z.boolean(),
    canTerminal: z.boolean(),
    reasons: z.object({ merge: reason.optional(), send: reason.optional(), terminal: reason.optional() }).default({}),
  }),
  live: z.object({ workspaceId: z.string().min(1) }).optional(),
}).refine(summary => summary.countsKnown === undefined || summary.reviewRef !== undefined, { message: 'Versioned summary lacks its reference field' }) satisfies z.ZodType<ReviewSummary>

const fileSchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'unavailable']),
  additions: count.nullable(),
  deletions: count.nullable(),
  countsKnown: z.boolean().optional(),
  fileVersion: reviewedFileChange.shape.fileVersion.optional(),
  format: z.enum(['unloaded', 'text', 'binary', 'too_large', 'unavailable']).optional(),
  viewed: z.boolean().optional(),
  patch: z.string().nullable(),
  tooLarge: z.boolean().optional(),
  comments: count.default(0),
}) satisfies z.ZodType<ReviewFile>
const sentCommentSchema = z.object({ id: z.string().min(1), path: z.string().min(1), line: z.number().int().positive(), side: z.enum(['old', 'new']), body: z.string(), author: z.string(), sentAt: z.string().min(1) })
export const fileReadSchema = z.object({ reviewRef: taskReviewRef.optional(), file: fileSchema, comments: z.array(sentCommentSchema).default([]), nextCommentsCursor: z.string().min(1).optional() }) satisfies z.ZodType<ReviewFileRead>

const diffSchema = z.object({
  source: z.object({ kind: z.enum(['machine', 'checkpoint', 'commit', 'pr']), at: z.string().min(1), reclaimed: z.boolean(), stale: z.boolean().optional() }),
  live: z.boolean(),
  base: z.string().nullable(),
  head: z.string().nullable(),
  reviewRef: taskReviewRef.nullable().optional(),
  availability: diffSnapshot.shape.availability.optional(),
  reason: diffSnapshot.shape.reason.optional(),
  boardRevision: count.nullable().optional(),
  files: z.array(fileSchema),
  empty: z.boolean(),
  nextCursor: z.string().min(1).optional(),
}) satisfies z.ZodType<ReviewDiff>

export const readSchema = z.object({ summary: summarySchema, diff: diffSchema }) satisfies z.ZodType<ReviewRead>
export const checksSchema = z.array(z.object({ id: z.string().min(1), name: z.string().min(1), status: z.enum(['failed', 'passed', 'pending', 'neutral']), logExcerpt: z.string().optional(), logUrl: z.string().url().optional() })) satisfies z.ZodType<ReviewCheck[]>
export const checkObservationSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('complete'), reviewRef: taskReviewRef, checks: checksSchema }),
  z.object({ state: z.literal('not_applicable'), reviewRef: taskReviewRef, counts: z.null(), checks: z.array(z.never()).length(0) }),
])

const nativeCheck = z.strictObject({ id: z.string().min(1).max(256), nativeId: z.string().regex(/^[1-9]\d{0,39}$/),
  kind: z.enum(['check_run', 'commit_status']), name: z.string().min(1).max(200), nameTruncated: z.boolean(),
  status: z.enum(['failed', 'passed', 'pending', 'neutral']), conclusion: z.string().max(100).nullable(),
  logExcerpt: z.string().max(2000), logTruncated: z.boolean(), logUrl: z.string().url().max(4096).optional() })
export const nativeChecksSchema = z.strictObject({ state: z.literal('complete'), readOnly: z.literal(true),
  nativeRef: taskReviewNativeChecksRef, headSha: taskReviewNativeChecksRef.shape.headSha,
  observedAt: z.iso.datetime(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  counts: z.strictObject({ total: count.max(500), failed: count.max(500), passed: count.max(500), pending: count.max(500), neutral: count.max(500) }),
  checks: z.array(nativeCheck).max(500),
}).superRefine((value, context) => {
  const counts = { total: value.checks.length, failed: 0, passed: 0, pending: 0, neutral: 0 }
  for (const check of value.checks) counts[check.status]++
  if (value.headSha !== value.nativeRef.headSha || new Set(value.checks.map(check => check.id)).size !== value.checks.length
    || value.checks.some(check => check.id !== `github-native-check:${value.nativeRef.repositoryId}:${value.headSha}:${check.kind}:${check.nativeId}`)
    || (Object.keys(counts) as (keyof typeof counts)[]).some(key => counts[key] !== value.counts[key]))
    context.addIssue({ code: 'custom', message: 'Native checks are incomplete or belong to another source' })
}) satisfies z.ZodType<NativeReviewChecks>

export function sameNativeChecksReference(requested: TaskReviewNativeChecksRef, returned: TaskReviewNativeChecksRef): boolean {
  return requested.runId === returned.runId && requested.repoId === returned.repoId && requested.repositoryId === returned.repositoryId
    && requested.number === returned.number && requested.baseSha === returned.baseSha && requested.headSha === returned.headSha
}

export function sameReviewReference(requested: TaskReviewRef, returned: TaskReviewRef | null | undefined): boolean {
  return returned?.snapshotId === requested.snapshotId && returned.sourceVersion === requested.sourceVersion
}
