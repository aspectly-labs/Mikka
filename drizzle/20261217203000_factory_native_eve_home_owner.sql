-- migrate: reviewed-data #4379 Recognize only the authorized native Eve Bot Home in the same Factory ledger.
-- target: MIKKA_DATABASE_URL

-- A Bot may change owner without reassigning private historical homes.
CREATE UNIQUE INDEX threads_bot_home_owner_unique_idx
  ON threads (bot_id, owner_id) WHERE kind = 'bot_home';
DROP INDEX threads_bot_home_unique_idx;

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
