-- target: MIKKA_DATABASE_URL
-- Durable Linear OAuth re-authorization completion correlation (#5177).
ALTER TABLE linear_connections
  ADD COLUMN IF NOT EXISTS "authAttemptId" text,
  ADD COLUMN IF NOT EXISTS "reauthorizedAt" timestamptz;
