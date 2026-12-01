-- migrate: reviewed-data #3656 Preserve the account-ledger DELETE trigger split after the consolidated Workspace installer; no rows are changed.
-- target: DATABASE_URL
-- The APP migration defines the personal trigger function first. The split
-- Workspace database has no operation ledger; a consolidated database does.
DO $$
BEGIN
  IF to_regclass(format('%I.operation_ledger', current_schema())) IS NOT NULL THEN
    DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON operation_ledger;
    DROP TRIGGER IF EXISTS account_deletion_workspace_ledger_delete_guard ON operation_ledger;
    DROP TRIGGER IF EXISTS account_deletion_personal_ledger_delete_guard ON operation_ledger;
    CREATE TRIGGER account_deletion_workspace_guard BEFORE INSERT OR UPDATE ON operation_ledger
      FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write();
    CREATE TRIGGER account_deletion_workspace_ledger_delete_guard BEFORE DELETE ON operation_ledger
      FOR EACH ROW WHEN (OLD."workspaceId" IS DISTINCT FROM ('personal:' || OLD."ownerId"))
      EXECUTE FUNCTION mikka_account_guard_workspace_write();
    CREATE TRIGGER account_deletion_personal_ledger_delete_guard BEFORE DELETE ON operation_ledger
      FOR EACH ROW WHEN (OLD."workspaceId" IS NOT DISTINCT FROM ('personal:' || OLD."ownerId"))
      EXECUTE FUNCTION mikka_account_guard_personal_ledger_delete();
  END IF;
END;
$$;
