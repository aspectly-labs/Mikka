-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #0000 Let an ACL policy insert whose row already exists reach its ON CONFLICT handling during account deletion; no row is read for content, written or widened.
-- Production promote 46566324966 failed on 20261130173034 with 55000
-- account_deletion_pending: its backfill INSERT ... ON CONFLICT DO NOTHING
-- reached a Coordinator chat whose owner is under account deletion. The chat's
-- policy row already existed, so the insert would have written nothing, but
-- this BEFORE INSERT guard raised before PostgreSQL checked the conflict.
-- This file sorts before 20261130173034 so the runner applies it first on a
-- database that has not run that backfill yet.
--
-- An INSERT into resource_access_policies whose (kind,id) row exists cannot
-- create authority: DO NOTHING skips it, DO UPDATE runs this guard again as an
-- UPDATE on the existing row, and a plain INSERT fails with 23505. FOR KEY SHARE
-- keeps that row from being deleted until the transaction ends, so the insert
-- cannot become a new row. Every other INSERT, every UPDATE and every grant
-- write is guarded exactly as before.
CREATE OR REPLACE FUNCTION mikka_resource_acl_deletion_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text; tenant uuid;
BEGIN
  IF TG_TABLE_NAME='resource_access_policies' THEN
    IF TG_OP='UPDATE' AND (NEW.kind,NEW.id,NEW."workspaceId",NEW."ownerId",NEW.visibility,NEW."parentKind",NEW."parentId",NEW.provenance)
      IS NOT DISTINCT FROM (OLD.kind,OLD.id,OLD."workspaceId",OLD."ownerId",OLD.visibility,OLD."parentKind",OLD."parentId",OLD.provenance) THEN
      -- A grant deletion bumps its policy revision under the same lock. It
      -- changes no authority fields and must remain possible after freezing.
      RETURN NEW;
    END IF;
    IF TG_OP='INSERT' THEN
      PERFORM 1 FROM resource_access_policies WHERE kind=NEW.kind AND id=NEW.id FOR KEY SHARE;
      IF FOUND THEN RETURN NEW; END IF;
    END IF;
    owner_id:=NEW."ownerId"; tenant:=NEW."workspaceId";
  ELSE
    SELECT "ownerId","workspaceId" INTO owner_id,tenant FROM resource_access_policies
      WHERE kind=NEW."resourceKind" AND id=NEW."resourceId" FOR UPDATE;
    IF NEW."subjectKind"='account' THEN PERFORM mikka_account_assert_writable(NEW."subjectId"); END IF;
  END IF;
  PERFORM mikka_account_assert_writable(owner_id);
  IF EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='account_deletion_workspace_guards') THEN
    IF EXISTS(SELECT 1 FROM account_deletion_workspace_guards WHERE "workspaceId"=tenant) THEN
      RAISE EXCEPTION 'account_deletion_pending' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
