-- migrate: reviewed-data #4071 Add partial concurrent index on agent_runs.thread_id without modifying existing rows
-- target: MIKKA_DATABASE_URL
-- migrate: no-transaction

CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_runs_thread_id_idx
  ON agent_runs (thread_id) WHERE thread_id IS NOT NULL;
