-- target: MIKKA_DATABASE_URL

CREATE TABLE eve_thread_pr_bindings (
  root_run_id uuid PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  remote_key text NOT NULL,
  repository_id text NOT NULL,
  installation_id text NOT NULL,
  pull_number integer NOT NULL CHECK (pull_number > 0),
  pull_url text NOT NULL,
  branch text NOT NULL,
  head_sha text NOT NULL,
  session_id text UNIQUE,
  generation uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('github', 'integration-events')),
  subscriptions jsonb,
  stopped_at timestamptz
);

ALTER TABLE thread_queued_messages ADD COLUMN "systemEvent" jsonb;
