-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5171 additive nullable columns, threadId FK, subject CHECK, and workspace trigger update on factory_tasks (modifies zero existing rows)
-- Thread-first Factory schema (Option A Phase 1A): allow thread-only factory_tasks
-- with nullable issueId/sourceEventId, add threadId FK with ON DELETE CASCADE,
-- enforce subject presence CHECK, and update require_factory_task_workspace() to
-- resolve workspace tenancy from issues and/or threads. Modifies zero existing rows.

ALTER TABLE factory_tasks
  ALTER COLUMN "issueId" DROP NOT NULL,
  ALTER COLUMN "sourceEventId" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "threadId" uuid REFERENCES threads(id) ON DELETE CASCADE;

ALTER TABLE factory_tasks
  ADD CONSTRAINT factory_tasks_subject_check CHECK ("issueId" IS NOT NULL OR "threadId" IS NOT NULL);

CREATE OR REPLACE FUNCTION require_factory_task_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tenant uuid;
  issue_tenant uuid;
  thread_tenant uuid;
  bot_tenant uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."workspaceId" IS NOT NULL AND NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" THEN
    RAISE EXCEPTION 'taskWorkspaceTransferDenied' USING ERRCODE = '23514';
  END IF;
  IF NEW."issueId" IS NULL AND NEW."threadId" IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW."issueId" IS NOT NULL THEN
    SELECT "workspaceId" INTO issue_tenant FROM issues WHERE id = NEW."issueId" FOR SHARE;
    IF issue_tenant IS NULL THEN
      RAISE EXCEPTION 'taskWorkspaceUnresolved' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW."threadId" IS NOT NULL THEN
    SELECT workspace_id INTO thread_tenant FROM threads WHERE id = NEW."threadId" FOR SHARE;
    IF thread_tenant IS NULL THEN
      RAISE EXCEPTION 'taskWorkspaceUnresolved' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF issue_tenant IS NOT NULL AND thread_tenant IS NOT NULL AND issue_tenant <> thread_tenant THEN
    RAISE EXCEPTION 'taskWorkspaceMismatch' USING ERRCODE = '23514';
  END IF;
  tenant := COALESCE(issue_tenant, thread_tenant);
  IF NEW."workspaceId" IS NOT NULL AND NEW."workspaceId" <> tenant THEN
    RAISE EXCEPTION 'taskWorkspaceMismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW."botId" IS NOT NULL THEN
    SELECT "workspaceId" INTO bot_tenant FROM bots WHERE id = NEW."botId";
    IF bot_tenant IS NULL OR bot_tenant <> tenant THEN
      RAISE EXCEPTION 'taskWorkspaceMismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW."workspaceId" := tenant;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS require_factory_task_workspace ON factory_tasks;
CREATE TRIGGER require_factory_task_workspace
  BEFORE INSERT OR UPDATE OF "workspaceId", "issueId", "threadId", "botId" ON factory_tasks
  FOR EACH ROW EXECUTE FUNCTION require_factory_task_workspace();
