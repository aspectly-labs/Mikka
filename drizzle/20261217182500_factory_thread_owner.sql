-- migrate: reviewed-data #4066 Existing Factory ledger can own accepted work directly by Thread; no dummy Issue.
-- target: MIKKA_DATABASE_URL
ALTER TABLE factory_tasks ADD COLUMN thread_id uuid REFERENCES threads(id) ON DELETE CASCADE;
ALTER TABLE factory_tasks ADD CONSTRAINT factory_tasks_single_owner
  CHECK (("issueId" IS NULL) <> (thread_id IS NULL)) NOT VALID;
ALTER TABLE factory_tasks VALIDATE CONSTRAINT factory_tasks_single_owner;
ALTER TABLE factory_tasks ALTER COLUMN "issueId" DROP NOT NULL;
CREATE UNIQUE INDEX factory_tasks_thread_source_key
  ON factory_tasks("userId",thread_id,"sourceEventId") WHERE thread_id IS NOT NULL;

CREATE OR REPLACE FUNCTION require_factory_task_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tenant uuid; bot_tenant uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."workspaceId" IS NOT NULL AND NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" THEN
    RAISE EXCEPTION 'taskWorkspaceTransferDenied' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.thread_id IS DISTINCT FROM OLD.thread_id THEN
    RAISE EXCEPTION 'taskWorkspaceTransferDenied' USING ERRCODE = '23514';
  END IF;
  IF NEW.thread_id IS NULL THEN
    SELECT "workspaceId" INTO tenant FROM issues WHERE id=NEW."issueId" FOR SHARE;
  ELSE
    SELECT workspace_id INTO tenant FROM threads
      WHERE id=NEW.thread_id AND owner_id=NEW."userId"
        AND (kind='work' OR (kind='bot_home' AND NEW.route->>'origin'='eve' AND NEW."botId" IS NOT NULL))
        AND archived_at IS NULL AND issue_id IS NULL AND bot_id IS NOT DISTINCT FROM NEW."botId" FOR SHARE;
  END IF;
  IF tenant IS NULL THEN RAISE EXCEPTION 'taskWorkspaceUnresolved' USING ERRCODE = '23514'; END IF;
  IF NEW."workspaceId" IS NOT NULL AND NEW."workspaceId" <> tenant THEN
    RAISE EXCEPTION 'taskWorkspaceMismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW."botId" IS NOT NULL THEN
    SELECT "workspaceId" INTO bot_tenant FROM bots WHERE id=NEW."botId";
    IF bot_tenant IS NULL OR bot_tenant <> tenant THEN RAISE EXCEPTION 'taskWorkspaceMismatch' USING ERRCODE = '23514'; END IF;
  END IF;
  NEW."workspaceId" := tenant;
  RETURN NEW;
END;
$$;
DROP TRIGGER require_factory_task_workspace ON factory_tasks;
CREATE TRIGGER require_factory_task_workspace BEFORE INSERT OR UPDATE OF "workspaceId","issueId","botId",thread_id,"userId" ON factory_tasks
FOR EACH ROW EXECUTE FUNCTION require_factory_task_workspace();
