import 'server-only'
import type { GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import type { Pool, PoolClient } from 'pg'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { ActionFailureError } from '../action-error'
import { agentRuns } from '../db/schema'
import { writeTransaction } from '../operations/write-transaction'
import { factoryReplyTarget, pendingReplyRows, readQueuedControl, replySlot } from '../tenant-data/standalone-replies'
import { readOwnedThread, type OwnedThread } from '../thread-lifecycle-owner'

export type QueueRow = {
  id: string
  requestId: string
  requestedRunId: string
  runId: string
  rootRunId: string
  userId: string
  workspaceId: string
  text: string
  status: 'queued' | 'delivering' | 'cancelled' | 'sent' | 'failed'
  claimRunId?: string | null
  claimMode?: 'steer' | 'afterRun' | null
  failureCode: string | null
  systemEvent: GitHubThreadEvent | null
}

// Claims and moves serialize on the same root, even across worker changes.
async function lockQueueRoot(client: PoolClient, userId: string, chain: OwnedThread) {
  const [root] = await drizzle(client).select({
    workspaceId: agentRuns.workspaceId, threadReplacedBy: agentRuns.threadReplacedBy,
    codexPlanEnabled: agentRuns.codexPlanEnabled,
  }).from(agentRuns).where(and(
    eq(agentRuns.id, chain.rootRunId), eq(agentRuns.userId, userId),
    eq(agentRuns.threadId, chain.threadId),
  )).for('update')
  if (!root?.workspaceId || root.threadReplacedBy) throw new ActionFailureError('threadReplaced')
  return { workspaceId: root.workspaceId, codexPlanEnabled: root.codexPlanEnabled }
}

export function moveQueuedReply(pool: Pool, userId: string, chain: OwnedThread, messageId: string,
  action: 'moveUp' | 'moveDown', neighborToken: string) {
  return writeTransaction(pool, async client => {
    const root = await lockQueueRoot(client, userId, chain)
    const args = [userId, root.workspaceId, chain.rootRunId, messageId, neighborToken]
    // Lock both rows before checking adjacency. A concurrent cancellation must never leave a half-swap.
    const pair = await client.query(`SELECT id FROM thread_queued_messages q
      WHERE q."userId"=$1 AND q."workspaceId"=$2 AND q."rootRunId"=$3
        AND q.status='queued' AND q."systemEvent" IS NULL
        AND (q.id=$4 OR coalesce(q."slotRevision",q.id)=$5) ORDER BY q.id FOR UPDATE`, args)
    if (pair.rowCount !== 2) return 'tooLate' as const
    // Rotate both revisions so a delayed retry cannot undo a later move back to the same slots.
    const swapped = await client.query(`WITH visible AS (${pendingReplyRows})
      UPDATE thread_queued_messages q SET ("slotAt","slotId","slotRevision") =
        (coalesce(other."slotAt",other."createdAt"),coalesce(other."slotId",other.id),gen_random_uuid())
      FROM thread_queued_messages other, visible v
      WHERE v.id=$4 AND (CASE WHEN $6='moveUp' THEN v."moveUpToken" ELSE v."moveDownToken" END)=$5
        AND q.id=ANY($7::uuid[]) AND other.id=ANY($7::uuid[]) AND q.id<>other.id`,
      [...args, action, pair.rows.map(row => row.id)])
    return swapped.rowCount === 2 ? 'moved' as const : 'tooLate' as const
  })
}

// A claim can be replayed using only its original delivery target, mode and request key.
export async function claimQueuedReply(pool: Pool, userId: string, chain: OwnedThread,
  options: { recoverOnly: boolean; failedThrough: number; sendNowId?: string }) {
  const { recoverOnly, failedThrough, sendNowId } = options
  return writeTransaction(pool, async client => {
    const root = await lockQueueRoot(client, userId, chain)
    const { rows: [inFlight] } = await client.query<QueueRow>(
      `SELECT * FROM thread_queued_messages q WHERE "userId"=$1 AND "workspaceId"=$2 AND "rootRunId"=$3
         AND status='delivering' ORDER BY ${replySlot} LIMIT 1`, [userId, root.workspaceId, chain.rootRunId])
    if (inFlight) return !sendNowId || inFlight.id === sendNowId ? inFlight : undefined
    if (recoverOnly) return
    const current = await readOwnedThread(client, {
      threadId: chain.threadId, workspaceId: root.workspaceId, ownerId: userId,
    })
    if (current?.latestRunId !== chain.latestRunId || current.rootRunId !== chain.rootRunId) return
    // A device can acknowledge the previous message well before it answers.
    // Keep later messages editable until Eve and the worker are both ready.
    const target = await factoryReplyTarget(client, userId, chain.threadId, chain.latestRunId)
    if (target?.question || (target?.started && (!target.outcome || target.outcome === 'question'))) return
    if (sendNowId) {
      const control = await readQueuedControl(client, userId, sendNowId)
      if (control?.kind === 'compact') throw new ActionFailureError('threadDeliveryUnavailable')
    }
    const eligibleRuns = chain.attempts.slice(failedThrough + 1).map(attempt => attempt.runId)
    const { rows } = await client.query<QueueRow>(`UPDATE thread_queued_messages SET status='delivering',"claimRunId"=$5,"claimMode"=$6
      WHERE status='queued' AND id=(SELECT id FROM thread_queued_messages q WHERE q."userId"=$1 AND q."workspaceId"=$2 AND q."rootRunId"=$3
        AND q.status='queued' AND ($4::uuid IS NULL OR (q.id=$4 AND q."systemEvent" IS NULL))
        AND (q."systemEvent" IS NOT NULL OR q."runId"=ANY($8::uuid[]))
        AND ($7::boolean IS NOT TRUE OR q."systemEvent" IS NULL) ORDER BY ${replySlot} LIMIT 1) RETURNING *`,
      [userId, root.workspaceId, chain.rootRunId, sendNowId ?? null, chain.latestRunId,
        sendNowId ? 'steer' : 'afterRun', root.codexPlanEnabled, eligibleRuns])
    return rows[0]
  })
}
