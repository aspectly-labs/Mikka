-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #4365 Index current Work Thread archive heads without blocking existing receipt writers.
-- migrate: no-transaction
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS task_workspace_archive_objects_thread_head
  ON task_workspace_archive_objects ("headThreadId", "scopeHash")
  WHERE "headThreadId" IS NOT NULL AND "headIssueId" IS NOT NULL;
