import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { reviewAnchor, WorkspaceReviewError } from '@mikka/protocol/coding-workspace-review'
import { factoryEventId } from '../../factory/event-id'
import { jsonbSafeUuidSql, jsonbTextSql } from '../../primitives/jsonb-predicates'
import { resolveReviewScope, type ReviewActor, type ReviewScope } from '../diff/authority'
import { assertBatchSafe, readReviewBatch, reviewMasks, type NativeReviewBatchRow, type ReviewBatchRow } from '../diff/batch-store'
import { nativeHistoryBatch, nativeHistorySource, readReviewDeliveryPage, type NativeHistorySource } from '../diff/delivery'
import { diffDigest } from '../diff/patch'
import { reviewTaskOwner } from './context'
import type { TaskReviewHttpInput, TaskReviewHttpResult } from './http'
import { renderTaskSendReceipt, sendPlan } from './send'

const base = { workspaceId: z.uuid().optional(), nativeRef: z.string().min(1).max(2048), sourceVersion: nativeHistorySource.shape.sourceVersion }
const cursor = z.string().max(1024).optional()
const querySchema = z.discriminatedUnion('history', [
  z.strictObject({ ...base, history: z.literal('deliveries'), batchId: z.uuid().optional(), cursor })
    .refine(value => !(value.batchId && value.cursor)),
  z.strictObject({ ...base, history: z.literal('comments'), path: reviewAnchor.shape.path, cursor }),
  z.strictObject({ ...base, history: z.literal('send'), submissionId: z.uuid() }),
])
const commentCursor = z.strictObject({ kind: z.literal('native-comments:v2'), sourceDigest: nativeHistorySource.shape.sourceVersion,
  revision: z.number().int().nonnegative(), id: z.uuid() })
const conflict = () => new WorkspaceReviewError('workspace_review_conflict')
const unavailable = () => new WorkspaceReviewError('workspace_review_unavailable')

async function nativeComments(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, source: NativeHistorySource,
  path: string, cursor?: string) {
  const { rows: [board] } = await tx.query<{ revision: number }>('SELECT revision FROM coding_workspace_review_boards WHERE id=$1 FOR SHARE', [scope.boardId])
  if (!board) throw unavailable()
  const sourceDigest = diffDigest(JSON.stringify(['native-comments:v2', scope.boardId, actor.userId, source, path]))
  let after: z.infer<typeof commentCursor> | undefined
  if (cursor) {
    try { after = commentCursor.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))) }
    // error-cause: cursor text can include private arbitrary client data.
    catch { throw conflict() }
    if (after.sourceDigest !== sourceDigest || after.revision !== board.revision) throw conflict()
  }
  // Invalid IDs must reach the strict batch reader on every page, rather than
  // sorting beyond the limit and disappearing behind a UUID cursor.
  const { rows } = await tx.query<{ batchId: string; commentId: string | null; author: string; sentAt: Date }>(`SELECT * FROM (
    SELECT DISTINCT ON (${jsonbTextSql('c', 'id')}) b.id AS "batchId",${jsonbSafeUuidSql('c', 'id')} AS "commentId",
      coalesce(u.name,b."userId") AS author,b."updatedAt" AS "sentAt"
    FROM coding_workspace_review_batches b CROSS JOIN LATERAL jsonb_array_elements(b.input->'agent'->'comments') c
    LEFT JOIN "user" u ON u.id=b."userId"
    WHERE b."boardId"=$1 AND b."snapshotId" IS NULL AND b.destination='agent' AND b.state='accepted'
      AND ${jsonbTextSql('b.input', 'sourceVersion')}=$2 AND ${jsonbTextSql('b.input', 'runId')}=$3 AND ${jsonbTextSql('b.input', 'repoId')}=$4
      AND ${jsonbTextSql("c->'anchor'", 'path')}=$5
    ORDER BY ${jsonbTextSql('c', 'id')},b."updatedAt",b.id
  ) sent WHERE ("commentId" IS NULL OR $6::uuid IS NULL OR "commentId">$6::uuid)
    ORDER BY "commentId" NULLS FIRST LIMIT 101`,
  [scope.boardId, source.sourceVersion, source.nativeRef.runId, source.nativeRef.repoId, path, after?.id ?? null])
  const page = rows.slice(0, 100), ids = [...new Set(page.map(row => row.batchId))]
  // A 50-comment batch is transferred and checked once, not once per comment.
  const saved = ids.length ? (await tx.query<ReviewBatchRow>(`SELECT * FROM coding_workspace_review_batches
    WHERE "boardId"=$1 AND id=ANY($2::uuid[])`, [scope.boardId, ids])).rows : []
  if (saved.length !== ids.length) throw conflict()
  const masks = await reviewMasks(actor, scope), batches = new Map<string, NativeReviewBatchRow>()
  for (const row of saved) {
    const batch = nativeHistoryBatch({ userId: row.userId, workspaceId: actor.workspaceId }, scope, source, row)
    if (batch.destination !== 'agent' || batch.state !== 'accepted') throw conflict()
    assertBatchSafe(batch.input, masks)
    batches.set(row.id, batch)
  }
  const comments = page.map(row => {
    const batch = batches.get(row.batchId)
    if (!batch) throw conflict()
    const comment = batch.input.agent?.comments.find(item => item.id === row.commentId)
    if (!comment || comment.anchor.path !== path) throw conflict()
    return { ...comment, author: row.author, sentAt: row.sentAt.toISOString() }
  })
  return { comments, revision: board.revision, nextCursor: rows.length > 100 ? Buffer.from(JSON.stringify({
    kind: 'native-comments:v2', sourceDigest, revision: board.revision, id: rows[99]!.commentId,
  })).toString('base64url') : null }
}

/** A semantic alias points to the original parent, but cannot become one.
 * Both deterministic child receipts and their retained sources must agree. */
async function nativeSend(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, source: NativeHistorySource, submissionId: string) {
  const { rows: [parent] } = await tx.query<{ requestId: string; response: unknown }>(`SELECT "requestId",response
    FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND "userId"=$2 AND "requestId"=$3 AND action='task_send'`,
  [scope.boardId, actor.userId, submissionId])
  if (!parent) throw unavailable()
  const plan = sendPlan.parse(parent.response)
  if (plan.id !== parent.requestId || plan.id !== submissionId) throw conflict()
  const children = [{ destination: 'agent' as const, value: plan.agent }, ...(plan.github ? [{ destination: 'github' as const, value: plan.github }] : [])]
  const values: NativeReviewBatchRow[] = []
  for (const { destination, value } of children) {
    if (value.batchId !== factoryEventId(`workspace-task-${destination}-batch`, plan.id)
      || value.requestId !== factoryEventId(`workspace-task-${destination}-request`, plan.id)) throw conflict()
    const { rows: [receipt] } = await tx.query<{ action: string; response: unknown }>(`SELECT action,response
      FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND "userId"=$2 AND "requestId"=$3`,
    [scope.boardId, actor.userId, value.requestId])
    if (!receipt || receipt.action !== `batch_${destination}`
      || !isDeepStrictEqual(receipt.response, { batchId: value.batchId })) throw conflict()
    const batch = nativeHistoryBatch(actor, scope, source, await readReviewBatch(tx, actor, scope, value.batchId))
    if (batch.destination !== destination) throw conflict()
    values.push(batch)
  }
  if (values[1]) {
    const ordered = (comments: NonNullable<NativeReviewBatchRow['input']['agent']>['comments']) => [...comments].sort((a, b) => a.id.localeCompare(b.id))
    if (!isDeepStrictEqual(values[0]!.input.source, values[1].input.source)
      || !isDeepStrictEqual(ordered(values[0]!.input.agent!.comments), ordered(values[1].input.native!.write.comments))) throw conflict()
  }
  return renderTaskSendReceipt(tx, actor, scope, plan, source)
}

/** This branch reads only retained facts. It creates no binding, board,
 * snapshot, comment, batch, plan, provider request, queue or wake. */
export async function readNativeTaskHistory(input: TaskReviewHttpInput): Promise<TaskReviewHttpResult> {
  const query = querySchema.parse(input.input), { deps, actor, taskId, request } = input
  let reference: unknown
  try { reference = JSON.parse(query.nativeRef) }
  // error-cause: malformed source JSON is untrusted client text.
  catch { throw new CodingWorkspaceError('workspace_invalid_request') }
  const source = nativeHistorySource.parse({ nativeRef: reference, sourceVersion: query.sourceVersion })
  request.signal.throwIfAborted()
  const ownerId = await reviewTaskOwner(deps.database, actor, taskId)
  const scope = await resolveReviewScope(deps.database, deps.membership, actor, source.nativeRef.runId, source.nativeRef.repoId)
  if (scope.taskId !== taskId || scope.identity.ownerId !== ownerId) throw new CodingWorkspaceError('workspace_not_found')
  return { context: { taskId, ownerId, scope }, existingBoardOnly: true, render: async (tx, fresh) => {
    if (query.history === 'send') {
      const result = await nativeSend(tx, actor, fresh, source, query.submissionId)
      return { ...result, body: { readOnly: true, history: query.history, ...result.body } }
    }
    const result = query.history === 'deliveries'
      ? await readReviewDeliveryPage(tx, actor, fresh, source, { batchId: query.batchId, cursor: query.cursor })
      : await nativeComments(tx, actor, fresh, source, query.path, query.cursor)
    return { body: { readOnly: true, history: query.history, ...source, ...result } }
  } }
}
