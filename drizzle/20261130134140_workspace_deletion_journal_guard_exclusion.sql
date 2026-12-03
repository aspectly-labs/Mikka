-- migrate: reviewed-data #3656 Drop only the misplaced guard trigger from the application-owned deletion journal in shared deployments; no rows are rewritten, backfilled or deleted.
-- target: DATABASE_URL
-- In a shared/self-hosted database the workspace write barrier must never
-- fence the application-owned deletion journal itself: its stage updates are
-- the recovery write, not new tenant business writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF to_regclass('workspace_deletion_jobs') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON workspace_deletion_jobs;
  END IF;
END $$;
COMMIT;
