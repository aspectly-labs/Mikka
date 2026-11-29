-- migrate: reviewed-data #3506 Create an empty encrypted relay receipt table and indexes; no historical backfill or existing-row changes.
-- target: MIKKA_DATABASE_URL

-- #3417 reader first. The webhook route does not produce these rows yet.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE official_github_relay_receipts (
  id uuid PRIMARY KEY,
  stage text NOT NULL,
  app_id text NOT NULL,
  delivery_id text NOT NULL,
  event text NOT NULL,
  request_hash text NOT NULL,
  target_hash text NOT NULL,
  ciphertext text,
  iv text,
  key_version smallint,
  state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  last_outcome text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  retention_until timestamptz,
  CONSTRAINT official_github_relay_scope CHECK (
    stage IN ('production', 'preview') AND app_id ~ '^[1-9][0-9]{0,19}$'
    AND delivery_id ~ '^[A-Za-z0-9-]{1,100}$' AND event ~ '^[a-z_]{1,100}$'
    AND request_hash ~ '^[a-f0-9]{64}$' AND target_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT official_github_relay_payload CHECK (CASE state
    WHEN 'pending' THEN ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 24 AND 1800000
      AND ciphertext ~ '^[A-Za-z0-9+/]+={0,2}$' AND length(ciphertext) % 4 = 0
      AND iv IS NOT NULL AND iv ~ '^[A-Za-z0-9+/]{16}$' AND key_version IS NOT NULL AND key_version = 1
    WHEN 'delivered' THEN ciphertext IS NULL AND iv IS NULL AND key_version IS NULL
    WHEN 'expired' THEN ciphertext IS NULL AND iv IS NULL AND key_version IS NULL
    ELSE false END),
  CONSTRAINT official_github_relay_progress CHECK (
    attempts BETWEEN 0 AND 100000
    AND (lease_token IS NULL) = (lease_until IS NULL)
    AND (state = 'pending') = (next_attempt_at IS NOT NULL)
    AND (state <> 'pending') = (completed_at IS NOT NULL)
    AND (state <> 'pending') = (retention_until IS NOT NULL)
    AND (lease_until IS NULL OR (state = 'pending' AND attempts > 0 AND lease_until <= next_attempt_at))
    AND CASE state
      WHEN 'pending' THEN last_outcome IS NULL OR last_outcome IN ('configuration', 'payload', 'network', 'response')
      WHEN 'delivered' THEN last_outcome IS NOT NULL AND last_outcome = 'delivered'
      WHEN 'expired' THEN last_outcome IS NOT NULL AND last_outcome = 'expired'
      ELSE false END
  ),
  CONSTRAINT official_github_relay_times CHECK (
    isfinite(created_at) AND isfinite(expires_at)
    AND expires_at > created_at AND expires_at <= created_at + interval '24 hours'
    AND (next_attempt_at IS NULL OR (isfinite(next_attempt_at) AND next_attempt_at >= created_at AND next_attempt_at <= expires_at))
    AND (lease_until IS NULL OR (isfinite(lease_until) AND lease_until > created_at))
    AND (completed_at IS NULL OR (isfinite(completed_at) AND completed_at >= created_at))
    AND (retention_until IS NULL OR (isfinite(retention_until) AND retention_until > completed_at AND retention_until <= completed_at + interval '7 days'))
  ),
  UNIQUE (stage, app_id, delivery_id)
);
CREATE INDEX official_github_relay_due_idx ON official_github_relay_receipts(stage, next_attempt_at, id) WHERE state = 'pending';
CREATE INDEX official_github_relay_expiry_idx ON official_github_relay_receipts(stage, expires_at, id) WHERE state = 'pending';
CREATE INDEX official_github_relay_retention_idx ON official_github_relay_receipts(stage, retention_until, id) WHERE state <> 'pending';
COMMIT;
