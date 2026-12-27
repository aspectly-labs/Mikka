-- migrate: reviewed-data #4204 No existing rows are rewritten; deleting the first Bot in the future will clear its onboarding pointer without reassigning its history.
-- target: MIKKA_DATABASE_URL
-- #4066: the seed marker is for default chat routing only.
DROP TRIGGER IF EXISTS coordinator_bots_enforce_environment_null ON coordinator_bots;
DROP FUNCTION IF EXISTS mikka_enforce_coordinator_bot_environment();

-- Remember that onboarding happened even when its first Bot is removed. Never
-- transfer pre-Bot private history to a replacement default.
ALTER TABLE coordinator_bots DROP CONSTRAINT "coordinator_bots_botId_fkey",
  ALTER COLUMN "botId" DROP NOT NULL,
  ADD CONSTRAINT "coordinator_bots_botId_fkey" FOREIGN KEY ("botId") REFERENCES bots(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION mikka_enforce_threads_invariants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_workspace_id uuid;
  target_env_id uuid;
  issue_workspace_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
      RAISE EXCEPTION 'thread_workspace_immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind IS DISTINCT FROM OLD.kind THEN
      RAISE EXCEPTION 'thread_kind_immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.environment_id IS DISTINCT FROM OLD.environment_id THEN
      RAISE EXCEPTION 'thread_environment_immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.kind = 'bot_home' AND NEW.bot_id IS DISTINCT FROM OLD.bot_id THEN
      RAISE EXCEPTION 'bot_home_not_reparentable' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.issue_id IS NOT NULL THEN
    SELECT i."workspaceId"
      INTO issue_workspace_id
      FROM issues i
      WHERE i.id = NEW.issue_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'thread_issue_not_found' USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF issue_workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      RAISE EXCEPTION 'thread_issue_workspace_mismatch' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.bot_id IS NOT NULL THEN
    -- Lock the Bot row so concurrent Bot environment updates and Thread writes serialize.
    SELECT b."workspaceId", b."environmentId"
      INTO target_workspace_id, target_env_id
      FROM bots b
      WHERE b.id = NEW.bot_id
      FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'thread_bot_not_found' USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF target_workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      RAISE EXCEPTION 'thread_bot_workspace_mismatch' USING ERRCODE = 'check_violation';
    END IF;

    -- Keep historical unscoped content in place. Only metadata on the same
    -- binding may be updated; a new Thread or reparent always needs a match.
    IF TG_OP = 'UPDATE' AND OLD.environment_id IS NULL
       AND NEW.bot_id IS NOT DISTINCT FROM OLD.bot_id THEN RETURN NEW; END IF;
    IF target_env_id IS NULL THEN
      RAISE EXCEPTION 'standard_bot_requires_environment' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.environment_id IS DISTINCT FROM target_env_id THEN
      RAISE EXCEPTION 'thread_environment_mismatch' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION mikka_enforce_bot_environment_invariants()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."environmentId" IS DISTINCT FROM OLD."environmentId" THEN
    IF OLD."environmentId" IS NOT NULL OR EXISTS (
      SELECT 1 FROM threads WHERE bot_id = NEW.id AND environment_id IS NOT NULL
      AND environment_id IS DISTINCT FROM NEW."environmentId"
    ) THEN
      RAISE EXCEPTION 'bot_environment_immutable' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
