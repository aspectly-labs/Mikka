-- target: MIKKA_DATABASE_URL
-- Additive, no rewrite/backfill; previous application versions ignore these fields.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '20s';
ALTER TABLE suggestion_trigger_checks
  ADD COLUMN IF NOT EXISTS "reconcileLeaseToken" uuid,
  ADD COLUMN IF NOT EXISTS "reconcileAfter" timestamptz;
