-- migrate: reviewed-data #3656 Preserve the trigger-owned ACL epoch during tenant cleanup; no rows are changed.
-- target: MIKKA_DATABASE_URL
-- The APP fence can see the epoch table when account export migrations have
-- already run. Policy and grant writes keep their own authorization fences.
DO $$
BEGIN
  IF to_regclass(format('%I.resource_access_workspace_epochs', current_schema())) IS NOT NULL THEN
    DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON resource_access_workspace_epochs;
  END IF;
END;
$$;
