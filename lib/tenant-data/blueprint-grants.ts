import type { PoolClient } from 'pg'

export type WorkerBinding = { userId: string; workspaceId: string; runId: string; deviceId?: string }

// Bind a launch to the owner, workspace, active request and exact attempt.
// Only an already-ended pending provider recovery may use the second path.
export async function lockedWorkerRuns(tx: Pick<PoolClient, 'query'>, input: WorkerBinding, recovery: boolean) {
  const {rows}=await tx.query<{taskId:string;attemptId:string;stage:string;blueprint:unknown;profileId:string|null}>(`
    SELECT t.id AS "taskId",a.id AS "attemptId",t.stage,a.output->'blueprint' AS blueprint,
      r."agentDefinition"#>>'{agentProfile,profileId}' AS "profileId"
    FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id AND a.id=t."attemptId"
      AND a.stage=t.stage AND a."candidateId" IS NOT DISTINCT FROM t."candidateId"
    JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."issueId" IS NOT DISTINCT FROM t."issueId"
      AND (r."botId" IS NOT DISTINCT FROM t."botId" OR (t."issueId" IS NOT NULL AND t."botId" IS NOT NULL
        AND EXISTS (SELECT 1 FROM computer_run_bindings cb JOIN bots rb ON rb.id=cb."botId"
          AND rb."ownerId"=cb."ownerId" AND rb."workspaceId"=cb."workspaceId" AND rb."archivedAt" IS NULL
          WHERE cb."runId"=r.id AND cb."botId"=r."botId" AND cb."workspaceId"=t."workspaceId" AND cb."ownerId"=t."userId")))
    WHERE r.id=$1 AND t."userId"=$2 AND t."workspaceId"=$3 AND ($4::uuid IS NULL OR r."deviceId"=$4)
      AND r."deletedAt" IS NULL AND r."stopRequestedAt" IS NULL AND r."threadReplacedBy" IS NULL
      AND ((a.stage='execute' AND r.kind IN ('implement','fix')) OR (a.stage='spec' AND r.kind='plan')
        OR (a.stage='review' AND r.kind='acceptance'))
      AND r."conversationArchivedAt" IS NULL
      AND (CASE WHEN $5::boolean THEN r.status='failed' AND r."stopReason"='provider_failure'
          AND r.report#>>'{modelFallback,state}'='pending' AND r."finishedAt" IS NOT NULL
          AND t.status='running' AND a.status='running'
        ELSE r."finishedAt" IS NULL END)
      AND (t."botId" IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=t."botId"
        AND b."workspaceId"=t."workspaceId" AND b."ownerId"=t."userId" AND b."archivedAt" IS NULL))
      AND ((t."issueId" IS NOT NULL AND t.status='running' AND a.status='running'
        AND a.output->>'requestEpoch'=t."sourceEventId"::text AND (t."threadId" IS NULL OR t."threadId"=r.thread_id))
        OR (t."issueId" IS NULL AND t."threadId"=r.thread_id AND t.reason='direct_turn'
          AND t.status IN ('pending','running') AND a.status IN ('pending','running')
          AND EXISTS (SELECT 1 FROM threads th WHERE th.id=t."threadId" AND th.owner_id=t."userId"
            AND th.workspace_id=t."workspaceId" AND th.bot_id=t."botId" AND th.kind='work' AND th.archived_at IS NULL)
          AND EXISTS (SELECT 1 FROM factory_attempts prior WHERE prior."taskId"=t.id
            AND prior.id::text=a.output->>'foremanEventId' AND prior.position<a.position
            AND prior.stage='clarify' AND prior.status='passed' AND prior.output->>'foremanOutcome'='execution'
            AND prior.output->'delegation'->>'stage'=a.stage
            AND prior.output->'delegation'->>'digest'=a.output->'blueprint'->>'digest')))
      FOR UPDATE OF t,a`,[input.runId,input.userId,input.workspaceId,input.deviceId??null,recovery])
  return rows
}
