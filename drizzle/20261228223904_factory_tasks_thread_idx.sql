-- target: MIKKA_DATABASE_URL
-- migrate: no-transaction
-- migrate: reviewed-data #4966 concurrent partial unique index on thread-only factory_tasks rows (modifies zero existing rows)
-- Enforce at most one thread-only factory_tasks row per threadId without blocking writers.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS factory_tasks_thread_only_uidx
  ON factory_tasks ("threadId")
  WHERE "threadId" IS NOT NULL AND "issueId" IS NULL;
