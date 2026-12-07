-- target: MIKKA_DATABASE_URL

ALTER TABLE run_goal_progress ADD COLUMN pause_requested_at timestamptz;
