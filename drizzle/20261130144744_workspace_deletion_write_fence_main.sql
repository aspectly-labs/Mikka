-- migrate: reviewed-data #3656 Install the workspace deletion write fence on application tables; no rows are rewritten, backfilled or deleted.
-- target: MIKKA_DATABASE_URL
-- Split application databases cannot read the Workspace barrier table. They use
-- the application-owned deletion journal as the fence; shared databases keep the
-- existing account/workspace barrier and gain the same narrow deletion-consumer
-- exception for exact internal teardown updates.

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

-- Cover application tables added after the historical workspace guard. Keep
-- recovery/evidence ownership explicit: journal and outbox tables have their
-- own contracts; audit/event ledgers may append evidence but not rewrite it;
-- account-custody and billing evidence tables are retained outside tenant cleanup.
DO $$
DECLARE owned record;
BEGIN
  FOR owned IN
    SELECT DISTINCT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING(table_schema,table_name)
    WHERE c.table_schema=current_schema() AND t.table_type='BASE TABLE'
      AND c.column_name IN ('workspaceId','workspace_id')
      AND c.table_name NOT IN (
        'account_deletion_workspace_guards','workspace_deletion_jobs','workspace_audit_outbox',
        'byos_connections','byos_bindings','byos_secret_artifacts','byos_enrollment_transfers','byos_oauth_attempts',
        'hosted_card_claims','hosted_usage'
      )
    ORDER BY c.table_name
  LOOP
    IF owned.table_name IN ('workspace_audit_events','resource_access_events','improvement_team_skill_metadata','improvement_team_skill_reviews') THEN
      -- Earlier guard migrations installed the broader INSERT/UPDATE trigger
      -- before these append-only evidence tables were classified. Replace it
      -- here; their immutable rows may be appended by internal delete/archive
      -- triggers, while tenant updates remain fenced.
      EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON %I', owned.table_name);
      EXECUTE format('CREATE TRIGGER account_deletion_workspace_guard BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()', owned.table_name);
    ELSE
      EXECUTE format('DROP TRIGGER IF EXISTS account_deletion_workspace_guard ON %I', owned.table_name);
      EXECUTE format('CREATE TRIGGER account_deletion_workspace_guard BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mikka_account_guard_workspace_write()', owned.table_name);
    END IF;
  END LOOP;
END $$;

-- Historical issue child tables predate tenant keys and parent FKs. Fence them
-- through their parent issue while a deletion is frozen; the NOT VALID FK keeps
-- existing orphan evidence without validating it, while enforcing every new row.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='issue_documents_issue_fk' AND conrelid='issue_documents'::regclass) THEN
    ALTER TABLE issue_documents ADD CONSTRAINT issue_documents_issue_fk
      FOREIGN KEY ("issueId") REFERENCES issues(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='issue_versions_issue_fk' AND conrelid='issue_versions'::regclass) THEN
    ALTER TABLE issue_versions ADD CONSTRAINT issue_versions_issue_fk
      FOREIGN KEY ("issueId") REFERENCES issues(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='issue_members_issue_fk' AND conrelid='issue_members'::regclass) THEN
    ALTER TABLE issue_members ADD CONSTRAINT issue_members_issue_fk
      FOREIGN KEY ("issueId") REFERENCES issues(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
END $$;

DROP TRIGGER IF EXISTS workspace_deletion_keyless_child_guard ON issue_documents;
CREATE TRIGGER workspace_deletion_keyless_child_guard BEFORE INSERT OR UPDATE OR DELETE ON issue_documents
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_keyless_child_guard('issueId','issues');
DROP TRIGGER IF EXISTS workspace_deletion_keyless_child_guard ON issue_versions;
CREATE TRIGGER workspace_deletion_keyless_child_guard BEFORE INSERT OR UPDATE OR DELETE ON issue_versions
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_keyless_child_guard('issueId','issues');
DROP TRIGGER IF EXISTS workspace_deletion_keyless_child_guard ON issue_members;
CREATE TRIGGER workspace_deletion_keyless_child_guard BEFORE INSERT OR UPDATE OR DELETE ON issue_members
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_keyless_child_guard('issueId','issues');

COMMIT;
