-- target: MIKKA_DATABASE_URL

-- A reconnecting client can read outstanding SDK calls from the original run.
ALTER TABLE agent_runs ADD COLUMN input_requests jsonb;
