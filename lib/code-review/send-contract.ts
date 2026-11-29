import { z } from 'zod'
import { WORKSPACE_ERROR_CODES } from '@mikka/protocol/coding-workspace-common'
import { reviewBatchReceipt, taskReviewRef, taskReviewNativeRef, WORKSPACE_REVIEW_ERROR_CODES } from '@mikka/protocol/coding-workspace-review'
import type { AnyReviewSendReceipt, NativeReviewSendReceipt, ReviewSendReceipt } from './contract'

const fields = {
  submissionId: z.uuid(),
  agent: reviewBatchReceipt, github: reviewBatchReceipt.nullable(),
  error: z.enum([...WORKSPACE_ERROR_CODES, ...WORKSPACE_REVIEW_ERROR_CODES, 'github_permission']).optional(),
  reason: z.literal('github_permission').optional(),
}
const unknownDelivery = new Set(['workspace_review_delivery_uncertain', 'workspace_review_github_unavailable'])
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const agentDelivery = z.strictObject({ kind: z.enum(['run_message', 'run_continuation', 'factory_repair']),
  id: z.uuid(), runId: z.uuid(), messageId: z.uuid(), headSha: sha.optional() })
const nativeDelivery = z.strictObject({ kind: z.literal('github_review'), id: z.string().regex(/^[1-9]\d{0,39}$/),
  url: z.url().max(2048), headSha: sha, commitSha: sha, outdated: z.boolean().optional() })
  .refine(delivery => delivery.headSha === delivery.commitSha)

/** Validate the existing server projection without deriving opaque IDs from a
 * new request key. Board revisions and optional errors can change on replay. */
export const reviewSendReceipt = z.discriminatedUnion('state', [
  z.strictObject({ ...fields, reviewRef: taskReviewRef, state: z.literal('sent'), messageId: z.uuid(), attempt: z.number().int().positive() }),
  z.strictObject({ ...fields, reviewRef: taskReviewRef, state: z.enum(['pending', 'partial', 'rejected', 'blocked']) }),
]).superRefine(validateReceipt) satisfies z.ZodType<ReviewSendReceipt>
const nativeFields = { ...fields, nativeRef: taskReviewNativeRef, sourceVersion: z.string().regex(/^[a-f0-9]{64}$/), github: reviewBatchReceipt }
export const nativeReviewSendReceipt = z.discriminatedUnion('state', [
  z.strictObject({ ...nativeFields, state: z.literal('sent'), messageId: z.uuid(), attempt: z.number().int().positive() }),
  z.strictObject({ ...nativeFields, state: z.enum(['pending', 'partial', 'rejected', 'blocked']) }),
]).superRefine(validateReceipt) satisfies z.ZodType<NativeReviewSendReceipt>
export const anyReviewSendReceipt = z.union([reviewSendReceipt, nativeReviewSendReceipt])

function validateReceipt(receipt: AnyReviewSendReceipt, context: z.RefinementCtx) {
  const invalid = (message: string) => context.addIssue({ code: 'custom', message })
  const { agent, github } = receipt
  const sourceVersion = 'nativeRef' in receipt ? receipt.sourceVersion : receipt.reviewRef.sourceVersion
  if (agent.destination !== 'agent' || (github && github.destination !== 'github')) invalid('Wrong delivery destination')
  if (github?.batchId === agent.batchId) invalid('Child batches must be distinct')
  for (const child of [agent, github]) {
    if (!child) continue
    if (child.sourceVersion !== sourceVersion) invalid('Child source changed')
    if ((child.state === 'accepted') !== (child.delivery !== null)) invalid('Delivery does not match acceptance')
    if ('nativeRef' in receipt && child.delivery && child.delivery.headSha !== receipt.nativeRef.headSha) invalid('Native delivered commit changed')
  }
  if (agent.delivery) {
    const delivery = agent.delivery
    if (!agentDelivery.safeParse(delivery).success) invalid('Missing or invalid Agent delivery identity')
    if (delivery.kind === 'run_message' && delivery.id !== delivery.messageId) invalid('Agent message changed')
    if (delivery.kind === 'run_continuation' && delivery.id !== delivery.runId) invalid('Agent continuation changed')
  }
  if (github?.delivery && !nativeDelivery.safeParse(github.delivery).success) invalid('Missing or invalid native delivery identity')
  const both = agent.state === 'accepted' && (!github || github.state === 'accepted')
  const rejected = agent.state === 'rejected' || github?.state === 'rejected'
  const blocked = receipt.error !== undefined && !unknownDelivery.has(receipt.error)
  const state = both ? 'sent' : github?.state === 'accepted' && agent.state === 'rejected' ? 'partial'
    : rejected ? 'rejected' : blocked ? 'blocked' : 'pending'
  if (receipt.state !== state) invalid('Parent state does not match its child receipts')
  if (receipt.error === 'workspace_review_github_forbidden') invalid('Native permission error was not normalized')
  if ((receipt.error === 'github_permission') !== (receipt.reason === 'github_permission')) invalid('Permission reason changed')
  if (github?.state === 'rejected' && github.reason === 'authorization_changed' && receipt.error !== 'github_permission')
    invalid('Native permission refusal lost its reason')
  if (receipt.state === 'sent' && (receipt.messageId !== agent.delivery?.messageId || receipt.error || receipt.reason))
    invalid('Successful delivery has contradictory fields')
}

export function reviewSendStatus(receipt: AnyReviewSendReceipt): number {
  return receipt.state === 'sent' ? 200 : receipt.error === 'github_permission' ? 403 : receipt.state === 'pending' ? 202 : 409
}

/** Only compare stable identities supplied by the server. Child revisions are
 * separate observations; even within one response they need not be equal. */
type SendSource = { reviewRef: ReviewSendReceipt['reviewRef'] } | { nativeRef: NativeReviewSendReceipt['nativeRef']; sourceVersion: string }
export function sameSendSource(previous: SendSource, current: SendSource): boolean {
  if ('nativeRef' in previous || 'nativeRef' in current) return 'nativeRef' in previous && 'nativeRef' in current
    && previous.sourceVersion === current.sourceVersion
    && (['runId', 'repoId', 'repositoryId', 'number', 'baseSha', 'headSha'] as const).every(key => previous.nativeRef[key] === current.nativeRef[key])
  return previous.reviewRef.snapshotId === current.reviewRef.snapshotId && previous.reviewRef.sourceVersion === current.reviewRef.sourceVersion
}
export function sameSendReceipt(previous: AnyReviewSendReceipt, current: AnyReviewSendReceipt): boolean {
  return previous.submissionId === current.submissionId && previous.agent.batchId === current.agent.batchId
    && (previous.github === null ? current.github === null : previous.github.batchId === current.github?.batchId)
    && sameSendSource(previous, current)
}
