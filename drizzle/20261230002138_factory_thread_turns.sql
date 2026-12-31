-- target: MIKKA_DATABASE_URL
-- The Foreman can finish a question without a worker. A turn belongs to
-- its Factory attempt and its work thread, independently of agent_runs.
CREATE TABLE factory_thread_turns (
  attempt_id uuid PRIMARY KEY REFERENCES factory_attempts(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  environment_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_hash text NOT NULL,
  message text NOT NULL,
  settings jsonb NOT NULL,
  runtime jsonb NOT NULL,
  session_id text,
  outcome text CHECK (outcome IN ('answer','question','execution','cancelled','failed')),
  response text,
  failure_code text,
  worker_run_id uuid REFERENCES agent_runs(id) ON DELETE SET NULL,
  stop_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (owner_id, request_id),
  CHECK ((outcome IS NULL) = (finished_at IS NULL))
);
CREATE UNIQUE INDEX factory_thread_one_active_turn ON factory_thread_turns (thread_id) WHERE outcome IS NULL;
CREATE INDEX factory_thread_turn_history ON factory_thread_turns (thread_id,created_at DESC,attempt_id DESC);
