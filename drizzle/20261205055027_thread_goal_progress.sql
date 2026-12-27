-- target: MIKKA_DATABASE_URL

CREATE TABLE run_goal_progress (
  run_id uuid PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  data jsonb NOT NULL
);
