import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { diffSnapshot, reviewBatchReceipt, WorkspaceReviewError, type DiffSnapshot } from '@mikka/protocol/coding-workspace-review'
import type { ReviewActor, ReviewScope } from './authority'
import type { FrozenReviewBatch, NativeReviewBatchRow } from './batch-store'
import { diffDigest } from './patch'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const sourceEvidence = z.strictObject({
  version: z.literal(1), snapshotId: z.uuid(), scopeDigest: digest,
  workspaceId: z.uuid(), taskId: z.uuid().nullable(), runId: z.uuid(), repoId: z.uuid(),
  destination: z.enum(['agent', 'github']), fingerprint: digest, sourceVersion: digest,
  github: z.strictObject({ repositoryId: z.string().regex(/^[1-9]\d{0,39}$/),
    number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    headSha: sha.nullable(), targetBaseSha: sha.nullable(), diffBaseSha: sha.nullable() }),
  factory: diffSnapshot.shape.factory,
  // The existing frozen batch and both prepare inputs already allow at most 50.
  anchors: z.array(z.strictObject({ commentId: z.uuid(), sha256: digest })).max(50),
})
type BatchSource = { boardId: string; snapshotId: string; userId: string;
  destination: 'agent' | 'github'; fingerprint: string; input: FrozenReviewBatch }
type EvidenceActor = Pick<ReviewActor, 'userId' | 'workspaceId'>
type EvidenceScope = Pick<ReviewScope, 'identity' | 'taskId' | 'boardId'>
const conflict = () => new WorkspaceReviewError('workspace_review_conflict')

/** A bounded proof of the original prepare source, never current authority.
 * Arbitrarily long user/repository labels enter only the domain-separated hash;
 * the stored envelope contains no paths, comment bodies, notes or check logs. */
export function freezeBatchSourceEvidence(actor: EvidenceActor, scope: EvidenceScope, snapshot: DiffSnapshot, row: BatchSource) {
  if (snapshot.revision.source !== 'pull_request' || !snapshot.sourceAccess?.manifestComplete) return null
  const { identity } = scope, { input } = row
  if (!snapshot.pullRequest || !isDeepStrictEqual(snapshot.identity, identity) || snapshot.taskId !== scope.taskId
    || actor.workspaceId !== identity.workspaceId || row.boardId !== scope.boardId || row.userId !== actor.userId
    || row.snapshotId !== snapshot.id || input.runId !== identity.runId || input.repoId !== identity.repoId
    || input.sourceVersion !== snapshot.revision.version
    || row.fingerprint !== diffDigest(JSON.stringify([snapshot.id, row.destination, input]))) throw conflict()
  const comments = input.agent?.comments ?? (input.native?.write.kind === 'github_review' ? input.native.write.comments : [])
  const ids = comments.map(comment => comment.id).sort()
  if (new Set(ids).size !== ids.length || !isDeepStrictEqual(ids, [...input.commentIds].sort())) throw conflict()
  const anchors = comments.map(({ id, anchor }) => {
    if (anchor.snapshotId !== snapshot.id || anchor.sourceVersion !== snapshot.revision.version) throw conflict()
    return { commentId: id, sha256: diffDigest(JSON.stringify(['mikka-review-anchor:v1', anchor.snapshotId,
      anchor.sourceVersion, anchor.path, anchor.previousPath ?? null, anchor.side, anchor.lineStart, anchor.lineEnd, anchor.hunkFingerprint])) }
  }).sort((left, right) => left.commentId.localeCompare(right.commentId))
  return sourceEvidence.parse({ version: 1, snapshotId: snapshot.id,
    scopeDigest: diffDigest(JSON.stringify(['mikka-review-source:v1', scope.boardId, actor.workspaceId, actor.userId,
      identity.version, identity.runId, identity.repoId, identity.ownerId, identity.workspaceId, identity.repositoryKey, scope.taskId])),
    workspaceId: identity.workspaceId, taskId: scope.taskId, runId: identity.runId, repoId: identity.repoId,
    destination: row.destination, fingerprint: row.fingerprint, sourceVersion: snapshot.revision.version,
    github: { repositoryId: snapshot.sourceAccess.repositoryId, number: snapshot.pullRequest.number,
      headSha: snapshot.revision.headSha, targetBaseSha: snapshot.pullRequest.baseSha ?? null, diffBaseSha: snapshot.revision.baseSha },
    ...(snapshot.factory ? { factory: snapshot.factory } : {}), anchors })
}

/** NULL is the explicit legacy contract. A present invalid or transplanted
 * proof must never be downgraded to the legacy path. JSONB key order is immaterial. */
export function assertBatchSourceEvidence(actor: EvidenceActor, scope: EvidenceScope, snapshot: unknown,
  row: BatchSource & { sourceEvidence: unknown }) {
  if (row.sourceEvidence === null) return
  const saved = sourceEvidence.safeParse(row.sourceEvidence), source = diffSnapshot.safeParse(snapshot)
  if (!saved.success || !source.success) throw conflict()
  const expected = freezeBatchSourceEvidence(actor, scope, source.data, row)
  if (!expected || !isDeepStrictEqual(saved.data, expected)) throw conflict()
}

const nativeSourceEvidence = z.strictObject({ version: z.literal(2), scopeDigest: digest, sourceDigest: digest,
  workspaceId: z.uuid(), taskId: z.uuid(), runId: z.uuid(), repoId: z.uuid(),
  destination: z.enum(['agent', 'github']), fingerprint: digest, sourceVersion: digest,
  anchors: z.array(z.strictObject({ commentId: z.uuid(), sha256: digest })).max(50) })

/** Recompute the bounded immutable envelope from an independently resolved
 * retained scope. This does not observe GitHub or grant a provider effect. */
export function nativeBatchSourceEvidence(actor: EvidenceActor, scope: EvidenceScope, row: NativeReviewBatchRow) {
  const { identity } = scope, { input } = row
  if (row.snapshotId !== null || !scope.taskId || actor.workspaceId !== identity.workspaceId
    || actor.userId !== identity.ownerId || row.userId !== actor.userId || row.boardId !== scope.boardId
    || input.runId !== identity.runId || input.repoId !== identity.repoId
    || (row.destination === 'agent') !== Boolean(input.agent)
    || row.fingerprint !== diffDigest(JSON.stringify(['mikka-review-batch:v2', scope.boardId, actor.userId, row.destination, input]))) throw conflict()
  const comments = input.agent?.comments ?? input.native?.write.comments ?? []
  if (input.agent && Boolean(input.source.factory) !== Boolean(input.agent.factory)) throw conflict()
  if (input.source.factory && input.agent && (!input.agent.factory
    || input.source.factory.taskId !== input.agent.factory.taskId
    || input.source.factory.candidateId !== input.agent.factory.candidateId
    || input.source.factory.producerRunId !== input.agent.factory.producerRunId
    || input.source.factory.sha !== input.agent.factory.sha)) throw conflict()
  if (input.source.factory && input.source.factory.sha !== input.source.reference.headSha) throw conflict()
  const anchors = comments.map(({ id, anchor }) => ({ commentId: id,
    sha256: diffDigest(JSON.stringify(['mikka-review-anchor:v2', anchor])) }))
    .sort((left, right) => left.commentId.localeCompare(right.commentId))
  return nativeSourceEvidence.parse({ version: 2,
    scopeDigest: diffDigest(JSON.stringify(['mikka-review-scope:v2', scope.boardId, actor.workspaceId, actor.userId,
      identity.version, identity.runId, identity.repoId, identity.ownerId, identity.workspaceId, identity.repositoryKey, scope.taskId])),
    sourceDigest: diffDigest(JSON.stringify(['mikka-review-source:v2', input.sourceVersion, input.source])),
    workspaceId: identity.workspaceId, taskId: scope.taskId, runId: identity.runId, repoId: identity.repoId,
    destination: row.destination, fingerprint: row.fingerprint, sourceVersion: input.sourceVersion, anchors })
}

export function assertNativeBatchSourceEvidence(actor: EvidenceActor, scope: EvidenceScope, row: NativeReviewBatchRow) {
  const proof = nativeSourceEvidence.safeParse(row.sourceEvidence)
  if (!proof.success || !isDeepStrictEqual(proof.data, nativeBatchSourceEvidence(actor, scope, row))) throw conflict()
  if (row.receipt !== null) {
    const saved = reviewBatchReceipt.safeParse(row.receipt)
    if (!saved.success || saved.data.batchId !== row.id || saved.data.destination !== row.destination
      || saved.data.state !== row.state || saved.data.sourceVersion !== row.input.sourceVersion
      || (row.state === 'accepted') !== (saved.data.delivery !== null)
      || (saved.data.delivery && (row.destination === 'github'
        ? saved.data.delivery.kind !== 'github_review'
        : !['run_message', 'run_continuation', 'factory_repair'].includes(saved.data.delivery.kind)))) throw conflict()
  } else if (row.state === 'accepted') throw conflict()
}
