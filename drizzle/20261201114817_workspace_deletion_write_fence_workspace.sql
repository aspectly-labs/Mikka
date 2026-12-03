-- migrate: reviewed-data #3656 Complete workspace write-fence coverage and preserve audit delivery shape; no rows are rewritten, backfilled or deleted.
-- target: DATABASE_URL
-- The historical guard only covered tables that already had a workspace key when
-- it ran. Install the missing fence on ordinary tenant tables, while the audit
-- outbox remains append/delivery-only evidence rather than tenant business data.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';


CREATE OR REPLACE FUNCTION mikka_workspace_deletion_job_for_scope(scope uuid) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE job uuid;
BEGIN
  IF scope IS NULL THEN RETURN NULL; END IF;
  IF to_regclass(format('%I.workspace_deletion_jobs', current_schema())) IS NOT NULL THEN
    EXECUTE 'SELECT id FROM workspace_deletion_jobs WHERE "workspaceId"=$1 AND stage IN (''prepared'',''main_deleted'',''workspace_deleted'') LIMIT 1'
      INTO job USING scope;
    IF job IS NOT NULL THEN RETURN job; END IF;
  END IF;
  IF to_regclass(format('%I.account_deletion_workspace_guards', current_schema())) IS NOT NULL THEN
    EXECUTE 'SELECT "jobId" FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 LIMIT 1'
      INTO job USING scope;
  END IF;
  RETURN job;
END $$;

CREATE OR REPLACE FUNCTION mikka_workspace_deletion_consumer_owns(job uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks holder
    WHERE holder.pid=pg_backend_pid()
      AND holder.locktype='advisory' AND holder.mode='ExclusiveLock' AND holder.granted AND holder.objsubid=1
      AND ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-workspace-deletion-job:' || job::text,0)
  )
$$;

CREATE OR REPLACE FUNCTION mikka_workspace_keyless_child_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_column text := TG_ARGV[0];
  parent_table text := TG_ARGV[1];
  parent_value text;
  old_parent_value text;
  scope uuid;
  old_scope uuid;
  job uuid;
BEGIN
  parent_value := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD)->>parent_column ELSE to_jsonb(NEW)->>parent_column END;
  IF parent_value IS NOT NULL THEN
    EXECUTE format('SELECT %I::uuid FROM %I WHERE id=$1', 'workspaceId', parent_table) INTO scope USING parent_value::uuid;
  END IF;
  job := mikka_workspace_deletion_job_for_scope(scope);
  IF job IS NOT NULL THEN
    IF TG_OP='DELETE' AND mikka_workspace_deletion_consumer_owns(job) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
  END IF;
  IF TG_OP='UPDATE' THEN
    old_parent_value := to_jsonb(OLD)->>parent_column;
    IF old_parent_value IS DISTINCT FROM parent_value AND old_parent_value IS NOT NULL THEN
      EXECUTE format('SELECT %I::uuid FROM %I WHERE id=$1', 'workspaceId', parent_table) INTO old_scope USING old_parent_value::uuid;
      IF mikka_workspace_deletion_job_for_scope(old_scope) IS NOT NULL THEN
        RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
      END IF;
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION mikka_account_guard_workspace_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb;
  workspace_scope text;
  previous_scope text;
  deletion_job uuid;
  ledger_owner text;
  grant_value text := nullif(current_setting('mikka.account_cloud_cleanup_grant',true),'');
  workspace_job uuid;
BEGIN
  row_data := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  workspace_scope := COALESCE(row_data->>'workspaceId', row_data->>'workspace_id');
  ledger_owner := row_data->>'ownerId';
  IF TG_OP='UPDATE' THEN previous_scope := COALESCE(to_jsonb(OLD)->>'workspaceId', to_jsonb(OLD)->>'workspace_id');
  ELSE previous_scope := workspace_scope; END IF;
  IF workspace_scope IS NULL THEN
    IF TG_OP='UPDATE' AND previous_scope IS DISTINCT FROM workspace_scope
       AND previous_scope ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND mikka_workspace_deletion_job_for_scope(previous_scope::uuid) IS NOT NULL THEN
      RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME = 'operation_ledger'
     AND ledger_owner IS NOT NULL
     AND workspace_scope = 'personal:' || ledger_owner THEN
    PERFORM mikka_account_assert_writable(ledger_owner);
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  -- In a split deployment the application store has no guard table. Its durable
  -- fence is the prepared journal. In a shared store this also identifies the
  -- workspace job represented by account_deletion_workspace_guards.
  IF to_regclass(format('%I.workspace_deletion_jobs', current_schema())) IS NOT NULL THEN
    SELECT j.id INTO workspace_job FROM workspace_deletion_jobs j
      WHERE j."workspaceId"=workspace_scope::uuid
        AND j.stage IN ('prepared','main_deleted','workspace_deleted')
      LIMIT 1;
    -- The deletion consumer owns a dedicated physical session while it fences
    -- review capabilities and stops machines. Only UPDATEs on those exact
    -- control-plane tables may pass; INSERTs remain tenant business writes.
    IF workspace_job IS NOT NULL AND TG_OP='UPDATE'
       AND TG_TABLE_NAME IN ('agent_runs','thread_machines','cloud_machines','coding_review_sessions')
       AND previous_scope IS NOT DISTINCT FROM workspace_scope
       AND EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks holder
         WHERE holder.pid=pg_backend_pid()
           AND holder.locktype='advisory' AND holder.mode='ExclusiveLock' AND holder.granted AND holder.objsubid=1
           AND ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-workspace-deletion-job:' || workspace_job::text,0)
       ) THEN RETURN NEW; END IF;
  END IF;

  deletion_job := workspace_job;
  IF to_regclass(format('%I.account_deletion_workspace_guards', current_schema())) IS NOT NULL THEN
    IF deletion_job IS NULL THEN
      SELECT w."jobId" INTO deletion_job FROM account_deletion_workspace_guards w
        WHERE w."workspaceId"=workspace_scope::uuid LIMIT 1;
    END IF;
    -- The companion lock exists only while an account deletion job performs external cleanup.
    IF grant_value IS NOT NULL AND TG_OP='UPDATE' AND TG_TABLE_NAME IN ('agent_runs','cloud_machines') AND EXISTS (
      SELECT 1 FROM account_deletion_workspace_guards w
      JOIN account_deletion_guards g ON g."jobId"=w."jobId"
      JOIN pg_catalog.pg_locks holder ON holder.locktype='advisory' AND holder.mode='ExclusiveLock' AND holder.granted AND holder.objsubid=1
        AND ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-account-deletion-job:' || w."jobId"::text,0)
      JOIN pg_catalog.pg_locks child ON child.pid=holder.pid AND child.database=holder.database AND child.locktype='advisory'
        AND child.mode='ExclusiveLock' AND child.granted AND child.objsubid=1
        AND ((child.classid::bigint<<32) | child.objid::bigint)=hashtextextended('mikka-account-cloud-cleanup:' || w."jobId"::text || ':' || grant_value,0)
      WHERE w."workspaceId"=workspace_scope::uuid
        AND g."subjectId"=CASE WHEN TG_TABLE_NAME='agent_runs' THEN row_data->>'userId' ELSE ledger_owner END
    ) THEN RETURN NEW; END IF;
    IF TG_OP='DELETE' AND deletion_job IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_locks holder
      WHERE holder.pid=pg_backend_pid()
        AND holder.locktype='advisory' AND holder.mode='ExclusiveLock' AND holder.granted AND holder.objsubid=1
        AND ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-workspace-deletion-job:' || deletion_job::text,0)
    ) THEN RETURN OLD; END IF;
    IF EXISTS(SELECT 1 FROM account_deletion_workspace_guards WHERE "workspaceId"=workspace_scope::uuid) THEN
      RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
    END IF;
  END IF;

  -- DELETE is part of the fence: rollback/legacy binaries must fail closed
  -- instead of consuming a frozen workspace ahead of its journal. The consumer
  -- passes only while it holds the job lock on the same physical backend (the
  -- Workspace transaction takes that lock before tearing rows down).
  IF TG_OP='DELETE' AND deletion_job IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks holder
    WHERE holder.pid=pg_backend_pid()
      AND holder.locktype='advisory' AND holder.mode='ExclusiveLock' AND holder.granted AND holder.objsubid=1
      AND ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-workspace-deletion-job:' || deletion_job::text,0)
  ) THEN RETURN OLD; END IF;

  IF TG_OP='UPDATE' AND previous_scope IS DISTINCT FROM workspace_scope
     AND previous_scope ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    IF to_regclass(format('%I.workspace_deletion_jobs', current_schema())) IS NOT NULL THEN
      IF EXISTS(SELECT 1 FROM workspace_deletion_jobs j
        WHERE j."workspaceId"=previous_scope::uuid AND j.stage IN ('prepared','main_deleted','workspace_deleted') LIMIT 1) THEN
        RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
      END IF;
    END IF;
    IF to_regclass(format('%I.account_deletion_workspace_guards', current_schema())) IS NOT NULL THEN
      IF EXISTS(SELECT 1 FROM account_deletion_workspace_guards WHERE "workspaceId"=previous_scope::uuid) THEN
        RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
      END IF;
    END IF;
  END IF;

  IF deletion_job IS NOT NULL THEN
    RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION mikka_workspace_audit_outbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A committed audit intent is retained evidence, including the final
  -- workspace.deleted receipt. It must still be appendable while the workspace
  -- write barrier is active.
  IF TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
  END IF;
  -- Delivery may retry by touching only lastAttemptAt while the payload stays
  -- intact, then exactly once acknowledge with deliveredAt and payload=NULL.
  IF NEW."deliveredAt" IS NULL THEN
    IF NEW.payload IS DISTINCT FROM OLD.payload OR NEW."lastAttemptAt" IS DISTINCT FROM OLD."lastAttemptAt" THEN
      IF (OLD.payload IS NOT DISTINCT FROM NEW.payload)
         AND (OLD."deliveredAt" IS NULL)
         AND (NEW."lastAttemptAt" IS NOT NULL)
         AND (OLD."lastAttemptAt" IS DISTINCT FROM NEW."lastAttemptAt") THEN RETURN NEW; END IF;
      IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
      RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."deliveredAt" IS NULL AND NEW.payload IS NULL
     AND NEW."lastAttemptAt" IS NOT DISTINCT FROM OLD."lastAttemptAt" THEN RETURN NEW; END IF;
  IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
END $$;

DO $$
DECLARE owned record;
BEGIN
  FOR owned IN
    SELECT DISTINCT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING(table_schema,table_name)
    WHERE c.table_schema=current_schema() AND t.table_type='BASE TABLE'
      AND c.column_name IN ('workspaceId','workspace_id')
      AND c.table_name NOT IN ('account_deletion_workspace_guards','workspace_audit_outbox','workspace_deletion_jobs','mikka_task_identifier_aliases')
    ORDER BY c.table_name
  LOOP
    IF owned.table_name IN ('workspace_audit_events','resource_access_events','improvement_team_skill_metadata','improvement_team_skill_reviews') THEN
      -- Consolidated databases apply the historical workspace inventory after
      -- the APP fence because migrations are grouped by target. Reclassify
      -- these append-only evidence tables again so internal delete/archive
      -- triggers can append while tenant updates remain fenced.
      EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON %I', owned.table_name);
      EXECUTE format('CREATE TRIGGER account_deletion_workspace_guard BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()', owned.table_name);
    ELSE
      EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON %I', owned.table_name);
      EXECUTE format('CREATE TRIGGER account_deletion_workspace_guard BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()', owned.table_name);
    END IF;
  END LOOP;
END $$;

-- mikka_task_identifier_aliases is written only by the internal archival trigger
-- record_team_task_identifier_alias; no tenant or application write path exists.
DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON mikka_task_identifier_aliases;
DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON workspace_audit_outbox;
DROP TRIGGER IF EXISTS workspace_audit_outbox_guard ON workspace_audit_outbox;
CREATE TRIGGER workspace_audit_outbox_guard BEFORE INSERT OR UPDATE ON workspace_audit_outbox
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_audit_outbox_guard();

-- mikka_team_members has no tenant column and historically no parent FK. Fence
-- it through mikka_teams during deletion; the NOT VALID FK preserves existing
-- orphan evidence but prevents new orphans and cascades future parent teardown.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='mikka_team_members_team_fk' AND conrelid='mikka_team_members'::regclass) THEN
    ALTER TABLE mikka_team_members ADD CONSTRAINT mikka_team_members_team_fk
      FOREIGN KEY ("teamId") REFERENCES mikka_teams(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
END $$;
DROP TRIGGER IF EXISTS workspace_deletion_keyless_child_guard ON mikka_team_members;
CREATE TRIGGER workspace_deletion_keyless_child_guard BEFORE INSERT OR UPDATE OR DELETE ON mikka_team_members
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_keyless_child_guard('teamId','mikka_teams');

COMMIT;
