-- target: MIKKA_DATABASE_URL
-- Why a sandbox kill for a deleted workspace has not gone through yet, and
-- when to try again (lib/cloud-computer/workspace-teardown.ts). "lastError" is
-- an error name and code only (cleanupErrorIdentifier), never provider text or
-- a key. "nextAttemptAt" spaces out retries: a kill that keeps failing for the
-- same reason is not retried every minute forever. Existing rows keep NULL and
-- are retried at once.
ALTER TABLE sandbox_kill_retries ADD COLUMN IF NOT EXISTS "lastError" text;
ALTER TABLE sandbox_kill_retries ADD COLUMN IF NOT EXISTS "nextAttemptAt" timestamptz;
