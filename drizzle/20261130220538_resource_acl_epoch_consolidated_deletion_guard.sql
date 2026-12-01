-- migrate: reviewed-data #3654 Keep derived ACL epoch updates available during guarded account cleanup without changing resource authorization.
-- target: DATABASE_URL
-- A consolidated replay installs the generic Workspace guard after the APP
-- epoch table exists. Epoch updates record authority reductions during cleanup,
-- so this table uses the same bookkeeping exception as the ACL event tables.
-- A split Workspace database has no APP epoch table.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema=current_schema() AND table_name='resource_access_workspace_epochs'
  ) THEN
    DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON resource_access_workspace_epochs;
  END IF;
END;
$$;
