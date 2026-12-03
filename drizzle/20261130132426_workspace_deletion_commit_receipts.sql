-- migrate: reviewed-data #3656 Add nullable workspace deletion receipt columns; existing barrier rows keep NULL and no rows are rewritten, backfilled or deleted.
-- target: DATABASE_URL
-- The workspace-side deletion barrier already commits with the Workspace
-- cleanup. Keep the original deletion counts on that durable receipt so the
-- application journal can be repaired after a cross-database commit gap.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE account_deletion_workspace_guards
  ADD COLUMN IF NOT EXISTS "deletedCounts" jsonb,
  ADD COLUMN IF NOT EXISTS "committedAt" timestamptz;
COMMIT;
