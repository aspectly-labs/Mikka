-- target: MIKKA_DATABASE_URL
-- First-send local thread worktree checkout attempts, independent of Worker runs.
CREATE TABLE thread_checkout_attempts (
  attempt_id uuid PRIMARY KEY REFERENCES factory_thread_turns(attempt_id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  environment_id uuid NOT NULL,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  repositories jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'failed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK ((state = 'pending') = (settled_at IS NULL))
);
CREATE UNIQUE INDEX thread_checkout_one_pending_per_thread ON thread_checkout_attempts (thread_id) WHERE state = 'pending';
CREATE INDEX thread_checkout_device_queue ON thread_checkout_attempts (device_id, created_at, attempt_id) WHERE state = 'pending';
CREATE INDEX thread_checkout_ready_lookup ON thread_checkout_attempts (thread_id, device_id, settled_at DESC) WHERE state = 'ready';
