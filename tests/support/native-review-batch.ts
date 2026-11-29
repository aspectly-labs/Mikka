import { createHash, randomUUID } from 'node:crypto'
import type { ReviewActor, ReviewScope } from '../../lib/coding-workspace/diff/authority'
import type { NativeReviewBatch, NativeReviewBatchRow } from '../../lib/coding-workspace/diff/batch-store'
import type { ReviewBatchReceipt } from '@mikka/protocol/coding-workspace-review'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Independent persisted-wire fixture: no production v2 parser/proof/writer is
 * called. The identical bytes can therefore exercise the previous reader. */
export function nativeBatchFixture(actor: Pick<ReviewActor, 'userId' | 'workspaceId'>, scope: ReviewScope,
  input: NativeReviewBatch, options: { id?: string; state?: ReviewBatchReceipt['state']; delivery?: ReviewBatchReceipt['delivery'] } = {}): NativeReviewBatchRow {
  const destination = input.agent ? 'agent' as const : 'github' as const, id = options.id ?? randomUUID(), state = options.state ?? 'prepared'
  const fingerprint = digest(['mikka-review-batch:v2', scope.boardId, actor.userId, destination, input])
  const comments = input.agent?.comments ?? input.native!.write.comments, identity = scope.identity
  const sourceEvidence = { version: 2,
    scopeDigest: digest(['mikka-review-scope:v2', scope.boardId, actor.workspaceId, actor.userId,
      identity.version, identity.runId, identity.repoId, identity.ownerId, identity.workspaceId, identity.repositoryKey, scope.taskId]),
    sourceDigest: digest(['mikka-review-source:v2', input.sourceVersion, input.source]),
    workspaceId: identity.workspaceId, taskId: scope.taskId, runId: identity.runId, repoId: identity.repoId,
    destination, fingerprint, sourceVersion: input.sourceVersion,
    anchors: comments.map(({ id, anchor }) => ({ commentId: id, sha256: digest(['mikka-review-anchor:v2', anchor]) }))
      .sort((left, right) => left.commentId.localeCompare(right.commentId)) }
  return { id, boardId: scope.boardId, snapshotId: null, userId: actor.userId, destination, state, fingerprint, input, sourceEvidence,
    receipt: state === 'prepared' ? null : { batchId: id, destination, state, sourceVersion: input.sourceVersion,
      revision: 0, delivery: options.delivery ?? null } }
}
