-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5171 Creates additive device_foremen and bot_device_models tables; modifies zero existing rows.
-- A paired device advertises model names only. Connection details and
-- credentials never leave the enrolled daemon.
CREATE TABLE device_foremen (
  device_id uuid PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  model text NOT NULL,
  models text[] NOT NULL,
  configured_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(models) BETWEEN 1 AND 128 AND model=ANY(models))
);
CREATE INDEX device_foremen_owner ON device_foremen(owner_id,configured_at);
CREATE TABLE bot_device_models (
  bot_id uuid PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  device_id uuid NOT NULL REFERENCES device_foremen(device_id) ON DELETE CASCADE,
  model text NOT NULL
);
ALTER TABLE factory_thread_turns
  ADD COLUMN execution_device_id uuid REFERENCES devices(id),
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN lease_token_id uuid,
  ADD COLUMN home_event_id uuid REFERENCES coordinator_events(id) ON DELETE CASCADE;
CREATE INDEX device_foreman_queue ON factory_thread_turns(execution_device_id,created_at)
  WHERE execution_device_id IS NOT NULL AND outcome IS NULL;
