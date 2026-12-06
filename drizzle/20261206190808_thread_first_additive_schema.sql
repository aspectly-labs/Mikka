-- migrate: reviewed-data #4071 Add first-class threads table, nullable agent_runs.thread_id column, and invariant guard triggers; additive only, modifies zero existing rows.
-- target: MIKKA_DATABASE_URL

-- Stage 2 (Slice 1) of ADR 2026-12-06-1325-product-architecture-subtraction.md:
-- First-class `threads` entity, direct `agent_runs.thread_id` ownership, and
-- DB-level invariants for bot_home uniqueness, immutable Thread.environment_id,
-- rigid Bot <-> Thread Environment alignment, cross-workspace guards, and reparenting rules.

CREATE TABLE threads (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  owner_id text REFERENCES "user"(id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'bot_home')),
  bot_id uuid REFERENCES bots(id) ON DELETE SET NULL,
  environment_id uuid,
  issue_id uuid REFERENCES issues(id) ON DELETE SET NULL,
  title text,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'bot_home' OR bot_id IS NOT NULL)
);

CREATE UNIQUE INDEX threads_bot_home_unique_idx
  ON threads (bot_id) WHERE kind = 'bot_home';

CREATE INDEX threads_workspace_updated_idx
  ON threads (workspace_id, archived_at, updated_at DESC, id);

CREATE INDEX threads_workspace_bot_idx
  ON threads (workspace_id, bot_id) WHERE bot_id IS NOT NULL;

CREATE INDEX threads_workspace_issue_idx
  ON threads (workspace_id, issue_id) WHERE issue_id IS NOT NULL;

ALTER TABLE agent_runs
  ADD COLUMN thread_id uuid REFERENCES threads(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION mikka_enforce_threads_invariants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_workspace_id uuid;
  target_env_id uuid;
  target_is_coordinator boolean;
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
      FOR KEY SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'thread_bot_not_found' USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF target_workspace_id IS DISTINCT FROM NEW.workspace_id THEN
      RAISE EXCEPTION 'thread_bot_workspace_mismatch' USING ERRCODE = 'check_violation';
    END IF;

    SELECT EXISTS (SELECT 1 FROM coordinator_bots cb WHERE cb."botId" = NEW.bot_id)
      INTO target_is_coordinator;

    IF target_is_coordinator THEN
      IF NEW.environment_id IS NOT NULL THEN
        RAISE EXCEPTION 'coordinator_thread_environment_must_be_null' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      IF target_env_id IS NULL THEN
        RAISE EXCEPTION 'standard_bot_requires_environment' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.environment_id IS DISTINCT FROM target_env_id THEN
        RAISE EXCEPTION 'thread_environment_mismatch' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER threads_enforce_invariants
  BEFORE INSERT OR UPDATE ON threads
  FOR EACH ROW
  EXECUTE FUNCTION mikka_enforce_threads_invariants();

CREATE OR REPLACE FUNCTION mikka_enforce_run_thread_workspace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  thread_workspace_id uuid;
BEGIN
  IF NEW.thread_id IS NOT NULL THEN
    SELECT t.workspace_id
      INTO thread_workspace_id
      FROM threads t
      WHERE t.id = NEW.thread_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'run_thread_not_found' USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF thread_workspace_id IS DISTINCT FROM NEW."workspaceId" THEN
      RAISE EXCEPTION 'run_thread_workspace_mismatch' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER agent_runs_enforce_thread_workspace
  BEFORE INSERT OR UPDATE OF thread_id, "workspaceId" ON agent_runs
  FOR EACH ROW
  EXECUTE FUNCTION mikka_enforce_run_thread_workspace();

CREATE OR REPLACE FUNCTION mikka_enforce_bot_environment_invariants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."environmentId" IS DISTINCT FROM OLD."environmentId" THEN
    IF NEW."environmentId" IS NOT NULL
       AND EXISTS (SELECT 1 FROM coordinator_bots cb WHERE cb."botId" = NEW.id) THEN
      RAISE EXCEPTION 'coordinator_environment_must_be_null' USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (
      SELECT 1 FROM threads t
      WHERE t.bot_id = NEW.id AND t.environment_id IS DISTINCT FROM NEW."environmentId"
    ) THEN
      RAISE EXCEPTION 'bot_environment_bound_by_threads' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER bots_enforce_environment_invariants
  BEFORE UPDATE ON bots
  FOR EACH ROW
  EXECUTE FUNCTION mikka_enforce_bot_environment_invariants();

CREATE OR REPLACE FUNCTION mikka_enforce_coordinator_bot_environment()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bots b WHERE b.id = NEW."botId" AND b."environmentId" IS NOT NULL) THEN
    RAISE EXCEPTION 'coordinator_environment_must_be_null' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER coordinator_bots_enforce_environment_null
  BEFORE INSERT OR UPDATE ON coordinator_bots
  FOR EACH ROW
  EXECUTE FUNCTION mikka_enforce_coordinator_bot_environment();

CREATE OR REPLACE FUNCTION mikka_cleanup_bot_home_threads()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM threads WHERE bot_id = OLD.id AND kind = 'bot_home';
  RETURN OLD;
END;
$$;

CREATE TRIGGER bots_cleanup_bot_home_threads
  BEFORE DELETE ON bots
  FOR EACH ROW
  EXECUTE FUNCTION mikka_cleanup_bot_home_threads();
