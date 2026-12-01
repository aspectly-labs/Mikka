-- migrate: reviewed-data #3656 Preserve scoped deletion consumers across split and consolidated stores; no business rows are modified.
-- target: MIKKA_DATABASE_URL
-- Keep the exclusive job session as the resumer mutex. A separate, shared
-- transaction capability authorizes scoped cleanup only for the matching barrier job.
-- APP and WS cleanup transactions may then coexist in a consolidated store,
-- including the existing account deletion consumer, without weakening tenant writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION mikka_workspace_deletion_consumer_owns(job uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks holder
    WHERE holder.pid=pg_backend_pid() AND holder.locktype='advisory'
      AND holder.granted AND holder.objsubid=1
      AND (
        (holder.mode='ExclusiveLock' AND
          ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-workspace-deletion-job:' || job::text,0))
        OR (holder.mode='ShareLock' AND
          ((holder.classid::bigint<<32) | holder.objid::bigint)=hashtextextended('mikka-deletion-scope:' || job::text,0))
      )
  )
$$;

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
      -- Removing the departing account's grant touches the policy with its
      -- existing values before the ACL trigger advances its revision.
      IF TG_OP='UPDATE' AND TG_TABLE_NAME='resource_access_policies' AND deletion_job IS NOT NULL THEN
        IF row_data=to_jsonb(OLD) AND mikka_workspace_deletion_consumer_owns(deletion_job)
           AND EXISTS (SELECT 1 FROM account_deletion_jobs j WHERE j.id=deletion_job AND j.stage='main_deleted')
        THEN RETURN NEW; END IF;
      END IF;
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
    IF TG_OP='DELETE' AND deletion_job IS NOT NULL AND mikka_workspace_deletion_consumer_owns(deletion_job) THEN RETURN OLD; END IF;
    IF EXISTS(SELECT 1 FROM account_deletion_workspace_guards WHERE "workspaceId"=workspace_scope::uuid) THEN
      RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
    END IF;
  END IF;

  -- DELETE is part of the fence: rollback/legacy binaries must fail closed
  -- instead of consuming a frozen workspace ahead of its journal. The consumer
  -- passes only while it holds the job lock on the same physical backend (the
  -- Workspace transaction takes that lock before tearing rows down).
  IF TG_OP='DELETE' AND deletion_job IS NOT NULL AND mikka_workspace_deletion_consumer_owns(deletion_job) THEN RETURN OLD; END IF;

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

COMMIT;
