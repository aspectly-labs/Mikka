-- migrate: reviewed-data #3656 Restore the existing custody acknowledgement predicate after consolidated workspace guard installation; no business rows are modified.
-- target: DATABASE_URL
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The Workspace inventory runs after APP migrations on consolidated databases.
-- Preserve the pre-existing companion-lock/shape check for custody UPDATEs;
-- ordinary writes and DELETE still run the workspace fence.
DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['byos_connections','byos_oauth_attempts','byos_secret_artifacts','byos_enrollment_transfers'] LOOP
    IF to_regclass(format('%I.%I',current_schema(),tab)) IS NULL THEN CONTINUE; END IF;
    IF to_regprocedure('mikka_account_allows_byos_cleanup(text,jsonb,jsonb)') IS NULL THEN
      RAISE EXCEPTION 'account_custody_guard_missing';
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON %I',tab);
    EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_byos_workspace_insert ON %I',tab);
    EXECUTE format('CREATE TRIGGER account_deletion_byos_workspace_insert BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()',tab);
    EXECUTE format('CREATE TRIGGER account_deletion_workspace_guard BEFORE UPDATE ON %I FOR EACH ROW WHEN (
      nullif(current_setting(''mikka.byos_cleanup_grant'',true),'''') IS NULL OR
      mikka_account_allows_byos_cleanup(%L,to_jsonb(OLD),to_jsonb(NEW)) IS NOT TRUE
    ) EXECUTE FUNCTION mikka_account_guard_workspace_write()',tab,tab);
    EXECUTE format('DROP TRIGGER IF EXISTS workspace_deletion_byos_delete_guard ON %I',tab);
    EXECUTE format('CREATE TRIGGER workspace_deletion_byos_delete_guard BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()',tab);
  END LOOP;
END $$;
COMMIT;
