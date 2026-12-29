import { currentTaskThreadRunSql } from '../task-thread-run'

// The current attempt can be an independent check or a human gate with no run.
// Prefer the task's explicit Thread, otherwise follow its primary attempts in
// stage order. Only tasks without any run bindings use the old issue lookup.
export const issueFactorySubject = `LEFT JOIN LATERAL (
    SELECT r.id, r.thread_id, previous.id AS "attemptId"
    FROM agent_runs r
    LEFT JOIN factory_attempts previous ON previous."taskId"=t.id AND previous."runId"=r.id
    LEFT JOIN threads th ON th.id=r.thread_id AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
      AND th.issue_id=t."issueId" AND th.bot_id IS NOT DISTINCT FROM t."botId"
      AND th.kind='work' AND th.archived_at IS NULL
    WHERE r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r."issueId"=t."issueId" AND r."botId" IS NOT DISTINCT FROM t."botId"
      AND ${currentTaskThreadRunSql} AND r."threadRelation" IS DISTINCT FROM 'subagent'
      AND r."threadReplacedBy" IS NULL AND (r.thread_id IS NULL OR th.id IS NOT NULL)
      AND CASE WHEN t."threadId" IS NOT NULL THEN r.thread_id=t."threadId"
        ELSE previous.id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM factory_attempts bound WHERE bound."taskId"=t.id AND bound."runId" IS NOT NULL)
        END
    ORDER BY (r.thread_id IS NOT NULL) DESC, previous.position DESC NULLS LAST, r."createdAt" DESC, r.id DESC LIMIT 1
  ) subject ON true`

export const answeredFactoryQuestion = `q."answerId" IS NOT NULL AND q.status IN ('answered','resuming')`
