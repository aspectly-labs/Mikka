import { sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { factoryEvents, issues, issueVersions } from '../db/schema'
import { factoryEventId } from '../factory/event-id'
import { pgStatement } from './pg-statement'

type Completion = { id: string; attemptId: string; issueId: string; userId: string }

// Only record a receipt when this attempt actually moved the board to Done.
// An issue someone closed manually has no such receipt.
export async function recordBoardCompletion(tx: PoolClient, task: Completion) {
  await tx.query(...pgStatement(sql`INSERT INTO ${factoryEvents} ("taskId","eventId",request,result)
    SELECT ${task.id},${factoryEventId('board-completed',task.attemptId)},'{"kind":"board_completed"}'::jsonb,
      jsonb_build_object('revision',i.revision) FROM ${issues} i WHERE i.id=${task.issueId} AND i.status='done'`))
}

// Called under the task lock only after verifying a new owner delegation.
// A late handoff must not undo a cancellation or another edit to the board.
export async function reopenCompletedIssue(tx: PoolClient, task: Completion & { workspaceId?: string | null }) {
  if (!task.workspaceId) return 'closed'
  const { rows: [issue] } = await tx.query<{status: string; reopened: boolean}>(...pgStatement(sql`
    WITH target AS (
      SELECT i.id, i.status, i.revision FROM ${issues} i
      WHERE i.id=${task.issueId} AND i."workspaceId"=${task.workspaceId} AND i."ownershipState"='bound'
      FOR UPDATE OF i
    ), saved AS (
      UPDATE ${issues} i SET status='todo', revision=i.revision+1, "updatedAt"=now()
      FROM target t, ${factoryEvents} e
      WHERE i.id=t.id AND t.status='done' AND e."taskId"=${task.id}
        AND e."eventId"=${factoryEventId('board-completed',task.attemptId)}
        AND e.request->>'kind'='board_completed' AND e.result->>'revision'=t.revision::text
      RETURNING i.id, i."userId", i.revision, i.title, i.content, i.status, i.priority
    ), versioned AS (
      INSERT INTO ${issueVersions} (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
      SELECT gen_random_uuid(),id,"userId",revision,title,content,status,priority,'user',${task.userId} FROM saved
    )
    SELECT status,EXISTS(SELECT 1 FROM saved) AS reopened FROM target`))
  if (!issue || (!issue.reopened && ['done','canceled','duplicate'].includes(issue.status))) return 'closed'
  return issue.reopened ? 'reopened' : 'active'
}
