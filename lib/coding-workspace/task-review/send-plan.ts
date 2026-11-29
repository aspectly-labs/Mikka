import 'server-only'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { WorkspaceReviewError } from '@mikka/protocol/coding-workspace-review'
import { jsonbSafeUuidSql } from '../../primitives/jsonb-predicates'
import { runChanged } from '../../live/panels'
import type { ReviewActor, ReviewScope } from '../diff/authority'
import { lockReviewBoard } from '../diff/batch-store'

const child = z.strictObject({ batchId: z.uuid(), requestId: z.uuid(), expectedRevision: z.number().int().nonnegative() })
export const sendPlan = z.strictObject({ version: z.literal(1), id: z.uuid(), submissionDigest: z.string().regex(/^[a-f0-9]{64}$/),
  agent: child, github: child.optional() })
export type SendPlan = z.infer<typeof sendPlan>

export async function priorTaskSendPlan(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, requestId: string, fingerprint: string) {
  const { rows: [prior] } = await tx.query<{ action: string; fingerprint: string; response: unknown }>(`SELECT action,fingerprint,response
    FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND "userId"=$2 AND "requestId"=$3`, [scope.boardId, actor.userId, requestId])
  if (!prior) return null
  if (prior.action !== 'task_send' || prior.fingerprint !== fingerprint) throw new WorkspaceReviewError('workspace_review_conflict')
  return sendPlan.parse(prior.response)
}

export async function semanticTaskSendPlan(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, submissionDigest: string) {
  const { rows: [duplicate] } = await tx.query<{ response: unknown }>(`SELECT r.response FROM coding_workspace_review_receipts r
    JOIN coding_workspace_review_batches a ON a.id=${jsonbSafeUuidSql(`r.response->'agent'`, 'batchId')}
    LEFT JOIN coding_workspace_review_batches g ON g.id=${jsonbSafeUuidSql(`r.response->'github'`, 'batchId')}
    WHERE r."boardId"=$1 AND r."userId"=$2 AND r.action='task_send' AND r.response->>'submissionDigest'=$3
      AND (g.state IS DISTINCT FROM 'rejected') AND (g.id IS NOT NULL OR a.state<>'rejected')
    ORDER BY r."createdAt",r."requestId" LIMIT 1`, [scope.boardId, actor.userId, submissionDigest])
  return duplicate ? sendPlan.parse(duplicate.response) : null
}

/** Both source versions retain the original canonical parent/child plan in
 * this transaction. A semantic alias never replaces the first parent's ID. */
export async function retainTaskSendPlan(tx: PoolClient, actor: ReviewActor, scope: ReviewScope,
  request: { requestId: string; fingerprint: string; submissionDigest: string }, freeze: (revision: number) => Promise<SendPlan>) {
  const board = await lockReviewBoard(tx, scope)
  const replay = await priorTaskSendPlan(tx, actor, scope, request.requestId, request.fingerprint)
  if (replay) return replay
  const duplicate = await semanticTaskSendPlan(tx, actor, scope, request.submissionDigest)
  if ((await tx.query<{ count: number }>('SELECT count(*)::int AS count FROM coding_workspace_review_receipts WHERE "boardId"=$1', [scope.boardId])).rows[0]!.count >= 49_997)
    throw new CodingWorkspaceError('workspace_limit_exceeded')
  const result = duplicate ?? await freeze(board.revision)
  await tx.query(`INSERT INTO coding_workspace_review_receipts ("boardId","userId","requestId",fingerprint,action,response)
    VALUES ($1,$2,$3,$4,'task_send',$5)`, [scope.boardId, actor.userId, request.requestId, request.fingerprint, result])
  await runChanged(tx, scope.identity.runId)
  return result
}
