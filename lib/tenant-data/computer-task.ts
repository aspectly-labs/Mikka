import { sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { agentRuns, bots, coordinatorEvents, factoryAttempts, factoryTasks, issues } from '../db/schema'
import { pgStatement } from './pg-statement'

export function stopUnfundedRun(scope: { userId: string; workspaceId: string }, runId: string, reason: string) {
  return pgStatement(sql`UPDATE ${agentRuns}
    SET "stopRequestedAt"=COALESCE("stopRequestedAt",now()),"stopReason"=COALESCE("stopReason",${reason}),
      error=COALESCE(error,${reason}),"updatedAt"=now()
    WHERE id=${runId} AND "userId"=${scope.userId} AND "workspaceId"=${scope.workspaceId}
      AND status NOT IN ('succeeded','failed','stopped','cancelled')`)
}

// The route has checked issue visibility. Only the authenticated actor's
// pending dispatch or Factory task can control their computer selection.
export async function pendingComputerDispatch(client: Pick<PoolClient, 'query'>,
  scope: { ownerId: string; workspaceId: string }, issueId: string) {
  const { rows: [pending] } = await client.query<{
    active: boolean; ready: boolean | null; botId: string | null; payload: Record<string, unknown> | null
    taskId: string | null; attemptId: string | null; revision: number | null; sourceEventId: string | null
    stage: string | null; blueprint: unknown
  }>(...pgStatement(sql`SELECT t.id IS NOT NULL AS active,t.id AS "taskId",t."attemptId",t.revision,t."sourceEventId",t.stage,
      a.output->'blueprint' AS blueprint,e."botId",e.payload,e.ready
    FROM ${issues} i LEFT JOIN LATERAL (
      SELECT task.id,task."attemptId",task.revision,task."sourceEventId",task."botId",task.stage,task.status,
        count(*) OVER () AS candidates FROM ${factoryTasks} task
      WHERE task."userId"=${scope.ownerId} AND task."issueId"=i.id AND task."workspaceId"=i."workspaceId"
        AND task.status NOT IN ('cancelled','revoked','passed')
      ORDER BY task."createdAt" DESC,task.id DESC LIMIT 1
    ) t ON true
    LEFT JOIN ${factoryAttempts} a ON t.candidates=1 AND t.status='pending' AND a.id=t."attemptId"
      AND a."taskId"=t.id AND a.stage=t.stage AND a.status=t.status AND a."runId" IS NULL
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
    LEFT JOIN LATERAL (
      SELECT c."botId",c.payload,(t.id IS NOT NULL OR c."deliveredAt" IS NOT NULL)
        AND c."wakeLastError" IS DISTINCT FROM 'threadReplaced'
        AND c.payload->>'stopRequested' IS DISTINCT FROM 'true' AND c.payload->>'stoppedBeforeTurn' IS DISTINCT FROM 'true' AS ready
      FROM ${coordinatorEvents} c
      WHERE c."userId"=${scope.ownerId} AND c.kind='user_message' AND (
        (t.id IS NULL AND c."issueId"=i.id AND c.payload ?| ARRAY['taskDestination','taskCommand','profileId','plannerId','schedule'])
        OR (c.id=t."sourceEventId" AND (c."issueId" IS NULL OR c."issueId"=i.id) AND c."botId"=t."botId"
          AND EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=c."botId" AND b."ownerId"=c."userId"
            AND b."workspaceId"=i."workspaceId" AND b."archivedAt" IS NULL)))
      ORDER BY c."createdAt" DESC,c.id DESC LIMIT 1
    ) e ON true WHERE i.id=${issueId} AND i."workspaceId"=${scope.workspaceId}`))
  return pending
}
