import { currentTaskThreadRunSql } from '../task-thread-run'

// The current attempt can be an independent check or a human gate with no run.
// Prefer the task's explicit Thread, otherwise follow its primary attempts in
// stage order. An unbound legacy issue can only point to a single eligible
// Thread. Several turns of that same Thread still have a unique destination.
export const issueFactorySubject = `LEFT JOIN LATERAL (
    SELECT r.id, r.thread_id, previous.id AS "attemptId",
      min(coalesce(r.thread_id,r.id)::text) OVER () = max(coalesce(r.thread_id,r.id)::text) OVER () AS unambiguous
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
  ) subject ON t."threadId" IS NOT NULL OR subject."attemptId" IS NOT NULL OR subject.unambiguous`

export const answeredFactoryQuestion = `q."answerId" IS NOT NULL AND q.status IN ('answered','resuming')`

// An attempt anchors the primary Thread, but a follow-up can supersede that
// run without adding a Factory attempt. Never promote a sibling from the issue.
export const issueFactoryTurn = `${issueFactorySubject}
  LEFT JOIN LATERAL (
    SELECT r.id,r.status,r.outcome,r."pauseReason",r."updatedAt" FROM agent_runs r
    WHERE r.thread_id=subject.thread_id AND r."userId"=t."userId"
      AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
      AND r."botId" IS NOT DISTINCT FROM t."botId" AND ${currentTaskThreadRunSql}
      AND r."threadRelation" IS DISTINCT FROM 'subagent' AND r."threadReplacedBy" IS NULL
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1
  ) turn ON true`

// Only the live primary worker can ask again or fail before reconciliation.
// The previous question's answer suppresses its own origin, not a successor.
export const issueTurnAttention = `CASE
  WHEN t.stage IN ('spec','execute') AND t.status IN ('running','waiting','pending')
    AND (t."threadId" IS NOT NULL OR subject."attemptId"=t."attemptId") THEN CASE
    WHEN turn.outcome='blocked' OR (turn.status='paused' AND turn."pauseReason"='quota_exhausted') THEN 'blocked'
    WHEN turn.status='paused' AND turn."pauseReason"='human_control' THEN 'question'
    WHEN (turn.status='waiting_input' OR (turn.outcome='needs_input'
      AND turn.status NOT IN ('queued','preparing','running','finishing','paused')))
      AND NOT EXISTS (SELECT 1 FROM factory_questions q
        WHERE q."userId"=t."userId" AND q."taskId"=t.id AND q."issueId"=t."issueId"
          AND q."candidateId" IS NOT DISTINCT FROM t."candidateId"
          AND q."originRunId"=turn.id AND ${answeredFactoryQuestion}) THEN 'question'
    WHEN turn.status IN ('failed','timed_out') OR turn.outcome='failed' THEN 'failed'
  END END`
