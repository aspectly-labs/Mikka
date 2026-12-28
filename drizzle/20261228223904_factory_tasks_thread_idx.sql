-- target: MIKKA_DATABASE_URL
-- migrate: no-transaction
-- Enforce at most one thread-only factory_tasks row per threadId without blocking writers.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS factory_tasks_thread_only_uidx
  ON factory_tasks ("threadId")
  WHERE "threadId" IS NOT NULL AND "issueId" IS NULL;
