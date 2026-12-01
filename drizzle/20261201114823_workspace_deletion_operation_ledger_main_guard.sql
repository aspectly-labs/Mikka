-- migrate: reviewed-data #3656 Let the active account deletion transaction purge its personal operation rows; no rows are changed.
-- target: MIKKA_DATABASE_URL
-- The APP consumer advances to main_deleted and takes the matching shared
-- deletion-scope lock in the same transaction before deleting owned rows.
CREATE FUNCTION mikka_account_guard_personal_ledger_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM account_deletion_guards guard
    JOIN account_deletion_jobs job ON job.id=guard."jobId" AND job."subjectUserId"=guard."subjectId"
    JOIN pg_catalog.pg_locks held ON held.pid=pg_backend_pid() AND held.locktype='advisory'
      AND held.mode='ShareLock' AND held.granted AND held.objsubid=1
      AND ((held.classid::bigint<<32) | held.objid::bigint)=hashtextextended('mikka-deletion-scope:' || job.id::text,0)
    WHERE guard."subjectId"=OLD."ownerId" AND job.stage='main_deleted'
  ) THEN RETURN OLD; END IF;
  PERFORM mikka_account_assert_writable(OLD."ownerId");
  RETURN OLD;
END;
$$;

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
