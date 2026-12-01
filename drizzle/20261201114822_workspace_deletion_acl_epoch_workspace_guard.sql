-- migrate: reviewed-data #3656 Preserve the trigger-owned ACL epoch in a consolidated database; no rows are changed.
-- target: DATABASE_URL
-- The Workspace fence runs after the APP group and can reinstall its generic
-- guard on a consolidated database. A split Workspace database has no epoch table.
DO $$
BEGIN
  IF to_regclass(format('%I.resource_access_workspace_epochs', current_schema())) IS NOT NULL THEN
    DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON resource_access_workspace_epochs;
  END IF;
END;
$$;
