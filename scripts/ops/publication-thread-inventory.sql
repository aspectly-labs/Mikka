-- #4072: read-only historical attribution, not authorization to read or publish a PR.
-- Intentionally starts at the receipt so unattributable rows cannot disappear.
WITH observed AS (
  SELECT p."runId" AS run_id, r.thread_id,
    CASE
      WHEN r.id IS NULL OR r."userId" IS DISTINCT FROM p."userId" THEN 'run_owner_unproven'
      WHEN r."issueId" IS DISTINCT FROM p."issueId" THEN 'run_task_mismatch'
      WHEN r.thread_id IS NULL THEN 'no_recorded_thread'
      WHEN t.id IS NULL OR r."workspaceId" IS NULL OR t.workspace_id IS DISTINCT FROM r."workspaceId"
        THEN 'thread_workspace_unproven'
      WHEN t.owner_id IS DISTINCT FROM p."userId" THEN 'thread_owner_unproven'
      WHEN t.kind <> 'work' THEN 'not_work_thread'
      WHEN t.issue_id IS DISTINCT FROM p."issueId" THEN 'task_link_changed'
      ELSE 'direct_match'
    END AS attribution
  FROM run_publications p
  LEFT JOIN agent_runs r ON r.id=p."runId"
  LEFT JOIN threads t ON t.id=r.thread_id
)
SELECT run_id, CASE WHEN attribution = 'direct_match' THEN thread_id END AS candidate_thread_id, attribution
FROM observed
