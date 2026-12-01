-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #PRNUM Add a guard trigger that refuses deleting a +mikka-smoke account; no existing row is read or changed.
-- Production smoke accounts (lib/smoke-account.ts, docs/operations/production-smoke.md
-- in mikka-cloud) are made once through normal sign-up and inbox verification, so
-- nothing can recreate one automatically. A cleanup, script or hand-written SQL that
-- deletes one blocks every production deploy. Retiring one is deliberate:
-- SET LOCAL mikka.smoke_account_retirement = 'allow' in the same transaction.
CREATE OR REPLACE FUNCTION mikka_smoke_account_delete_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.email ~* '^[^@[:space:]]+\+mikka-smoke(-[a-z0-9]+)*@[^@[:space:]]+$'
     AND coalesce(current_setting('mikka.smoke_account_retirement', true), '') <> 'allow' THEN
    RAISE EXCEPTION 'smoke_account_protected' USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS smoke_account_delete_guard ON "user";
CREATE TRIGGER smoke_account_delete_guard BEFORE DELETE ON "user"
  FOR EACH ROW EXECUTE FUNCTION mikka_smoke_account_delete_guard();
