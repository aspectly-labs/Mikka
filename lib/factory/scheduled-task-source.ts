import type { PoolClient } from 'pg'

/** A scheduler admission is not a user message. Only a host-created Factory route
 * for the persisted occurrence is a source; a worker cannot turn a report into one. */
export async function scheduledTaskSource(tx: PoolClient, userId: string, eventId: string, issueId: string, botId: string | null, attemptId?: string) {
  return (await tx.query<{id:string; stage:string; payload:Record<string,unknown>}>(`SELECT o.id,a.stage,'{}'::jsonb AS payload
    FROM factory_tasks f JOIN factory_attempts a ON a.id=f."attemptId" AND a."taskId"=f.id
    JOIN schedule_occurrences o ON o.id=f."sourceEventId" AND o.execution_decision='execute'
    JOIN user_schedules s ON s.id=o.schedule_id AND s.workspace_id=f."workspaceId"
    JOIN threads t ON t.id::text=f.route->>'threadId' AND t.issue_id=f."issueId" AND t.owner_id=f."userId"
     AND t.workspace_id=f."workspaceId" AND t.bot_id=f."botId" AND t.kind='work'
    WHERE f."userId"=$1 AND o.id=$2 AND f."issueId"=$3 AND f."botId"=$4 AND f.route->>'origin'='schedule'
      AND f.route->>'scheduleId'=s.id::text AND ($5::uuid IS NULL OR a.id=$5)`,[userId,eventId,issueId,botId,attemptId??null])).rows[0]
}
