import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { WorkspaceReviewError, reviewBatchReceipt, taskReviewNativeRef } from '@mikka/protocol/coding-workspace-review'
import { assertRetainedReviewBoard, withReviewTransaction, type RetainedReviewBoard, type ReviewActor, type ReviewScope } from './authority'
import type { DiffDependencies } from './service'
import { batchReceipt, frozenReviewBatch, nativeReviewBatch, readReviewBatch, type LegacyReviewBatchRow, type NativeReviewBatchRow, type ReviewBatchRow } from './batch-store'
import { assertBatchSourceEvidence, assertNativeBatchSourceEvidence } from './batch-source-evidence'
import { readDiffSnapshot } from './store'
import { diffDigest } from './patch'
import { jsonbTextSql } from '../../primitives/jsonb-predicates'

const cursorSchema = z.strictObject({ snapshotId: z.uuid(), sourceVersion: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().nonnegative(), createdAt: z.iso.datetime(), id: z.uuid() })
export const reviewDeliveryQuery = z.strictObject({ batchId: z.uuid().optional(), cursor: z.string().max(1024).optional() })
  .refine(value => !(value.batchId && value.cursor))
export const nativeHistorySource = z.strictObject({ nativeRef: taskReviewNativeRef, sourceVersion: cursorSchema.shape.sourceVersion })
export type NativeHistorySource = z.infer<typeof nativeHistorySource>
const nativeCursor = z.strictObject({ kind: z.literal('native-deliveries:v2'), sourceDigest: cursorSchema.shape.sourceVersion,
  revision: cursorSchema.shape.revision, createdAt: cursorSchema.shape.createdAt, id: cursorSchema.shape.id })

export function nativeHistoryBatch(actor: Pick<ReviewActor, 'userId' | 'workspaceId'>, scope: ReviewScope,
  source: NativeHistorySource, row: ReviewBatchRow): NativeReviewBatchRow {
  if (row.snapshotId !== null) throw new WorkspaceReviewError('workspace_review_unavailable')
  const input = nativeReviewBatch.parse(row.input), result: NativeReviewBatchRow = { ...row, snapshotId: null, input }
  if (input.sourceVersion !== source.sourceVersion || !isDeepStrictEqual(input.source.reference, source.nativeRef))
    throw new WorkspaceReviewError('workspace_review_conflict')
  assertNativeBatchSourceEvidence(actor, scope, result)
  return result
}

/** Historical delivery facts remain visible with local Task authority even
 * when a GitHub token is gone. No frozen body or provider permission is exposed. */
export async function readReviewDeliveries(deps: DiffDependencies, actor: ReviewActor, runId: string, repoId: string,
  source: string | NativeHistorySource, raw: z.infer<typeof reviewDeliveryQuery>, signal?: AbortSignal) {
  return withReviewTransaction(deps.database, deps.membership, actor, runId, repoId,
    (tx, scope) => readReviewDeliveryPage(tx, actor, scope, source, raw), { signal })
}

/** The original Run route and Task history share this same bounded reader. */
export async function readReviewDeliveryPage(tx: PoolClient, actor: ReviewActor, scope: ReviewScope,
  source: string | NativeHistorySource, raw: z.infer<typeof reviewDeliveryQuery>) {
  const input = reviewDeliveryQuery.parse(raw)
  if (typeof source !== 'string') {
    const reference = nativeHistorySource.parse(source)
    const { rows: [board] } = await tx.query<RetainedReviewBoard & { revision: number }>(
      'SELECT * FROM coding_workspace_review_boards WHERE id=$1 FOR SHARE', [scope.boardId])
    if (!board) throw new WorkspaceReviewError('workspace_review_unavailable')
    assertRetainedReviewBoard(scope, board)
    if (input.batchId) {
      const row = nativeHistoryBatch(actor, scope, reference, await readReviewBatch(tx, actor, scope, input.batchId))
      return { batch: await batchReceipt(tx, scope, row) }
    }
    const sourceDigest = diffDigest(JSON.stringify(['native-deliveries:v2', scope.boardId, actor.userId, reference]))
    let after: z.infer<typeof nativeCursor> | undefined
    if (input.cursor) {
      try { after = nativeCursor.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))) }
      // error-cause: cursors contain private arbitrary client text.
      catch { throw new WorkspaceReviewError('workspace_review_conflict') }
      if (after.sourceDigest !== sourceDigest || after.revision !== board.revision) throw new WorkspaceReviewError('workspace_review_conflict')
    }
    const { rows } = await tx.query<ReviewBatchRow & { createdAt: Date }>(`SELECT * FROM coding_workspace_review_batches
      WHERE "boardId"=$1 AND "userId"=$2 AND "snapshotId" IS NULL
        AND ${jsonbTextSql('input', 'sourceVersion')}=$3 AND ${jsonbTextSql('input', 'runId')}=$4 AND ${jsonbTextSql('input', 'repoId')}=$5
        AND ($6::timestamptz IS NULL OR ("createdAt",id)<($6,$7::uuid))
      ORDER BY "createdAt" DESC,id DESC LIMIT 51`, [scope.boardId, actor.userId, reference.sourceVersion,
    reference.nativeRef.runId, reference.nativeRef.repoId, after?.createdAt ?? null, after?.id ?? null])
    const page = rows.slice(0, 50), last = page.at(-1)
    const batches = page.map(row => {
      const saved = nativeHistoryBatch(actor, scope, reference, row)
      return reviewBatchReceipt.parse({ batchId: saved.id, destination: saved.destination, state: saved.state,
        sourceVersion: saved.input.sourceVersion, revision: board.revision, delivery: saved.receipt?.delivery ?? null,
        ...(saved.receipt?.reason ? { reason: saved.receipt.reason } : {}) })
    })
    return { batches, nextCursor: rows.length > 50 && last ? Buffer.from(JSON.stringify({ kind: 'native-deliveries:v2',
      sourceDigest, revision: board.revision, createdAt: last.createdAt.toISOString(), id: last.id })).toString('base64url') : null }
  }
    const snapshotId = source
    const snapshot = await readDiffSnapshot(tx, scope, snapshotId)
    if (input.batchId) {
      const row = await readReviewBatch(tx, actor, scope, input.batchId)
      if (row.snapshotId !== snapshotId) throw new WorkspaceReviewError('workspace_review_unavailable')
      return { batch: await batchReceipt(tx, scope, row) }
    }
    const { rows: [board] } = await tx.query<{ revision: number }>('SELECT revision FROM coding_workspace_review_boards WHERE id=$1 FOR SHARE', [scope.boardId])
    if (!board) throw new WorkspaceReviewError('workspace_review_unavailable')
    let after: z.infer<typeof cursorSchema> | undefined
    if (input.cursor) {
      try { after = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))) }
      // error-cause: a malformed client cursor can contain private arbitrary input.
      catch { throw new WorkspaceReviewError('workspace_review_conflict') }
      if (after.snapshotId !== snapshot.id || after.sourceVersion !== snapshot.revision.version || after.revision !== board.revision)
        throw new WorkspaceReviewError('workspace_review_conflict')
    }
    const { rows } = await tx.query<LegacyReviewBatchRow & { createdAt: Date }>(`SELECT * FROM coding_workspace_review_batches
      WHERE "boardId"=$1 AND "userId"=$2 AND "snapshotId"=$3
        AND ($4::timestamptz IS NULL OR ("createdAt",id)<($4,$5::uuid))
      ORDER BY "createdAt" DESC,id DESC LIMIT 51`, [scope.boardId, actor.userId, snapshotId, after?.createdAt ?? null, after?.id ?? null])
    const page = rows.slice(0, 50), last = page.at(-1)
    for (const row of page) if (row.sourceEvidence !== null)
      assertBatchSourceEvidence(actor, scope, snapshot, { ...row, input: frozenReviewBatch.parse(row.input) })
    return { batches: page.map(row => reviewBatchReceipt.parse({ batchId: row.id, destination: row.destination, state: row.state,
      sourceVersion: snapshot.revision.version, revision: board.revision, delivery: row.receipt?.delivery ?? null,
      ...(row.receipt?.reason ? { reason: row.receipt.reason } : {}) })),
    nextCursor: rows.length > 50 && last ? Buffer.from(JSON.stringify({ snapshotId: snapshot.id,
      sourceVersion: snapshot.revision.version, revision: board.revision, createdAt: last.createdAt.toISOString(), id: last.id })).toString('base64url') : null }
}
