-- migrate: reviewed-data #4464 Replace ACL constraints and functions for named Thread transcript access and scoped revocation without rewriting existing rows or issuing grants.
-- target: MIKKA_DATABASE_URL
-- #4066: Add a narrow, account-only Thread transcript capability to the
-- existing ACL. Do not transfer old grants or modify anonymous shares.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The runner records this file after COMMIT. A retry can find its own check already installed.
ALTER TABLE resource_access_grants DROP CONSTRAINT resource_access_grants_capabilities_check,
  DROP CONSTRAINT IF EXISTS resource_access_grants_named_transcript_scope,
  ADD CONSTRAINT resource_access_grants_capabilities_check CHECK (
    cardinality(capabilities)>0 AND capabilities <@ ARRAY['canDiscover','canReadMetadata','canReadContent','canComment','canSteer','canApprove','canManageAccess','canTransfer','canUseCredential','canUseMachine','canViewUsage','canViewBilling','canReadThreadTranscript']::text[]),
  ADD CONSTRAINT resource_access_grants_named_transcript_scope CHECK (
    NOT ('canReadThreadTranscript'=ANY(capabilities)) OR ("resourceKind"='thread' AND "subjectKind"='account'));

CREATE OR REPLACE FUNCTION mikka_resource_acl_allowed(subject_kind text, subject_id text, tenant uuid, resource_kind text, resource_id uuid, requested_action text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH RECURSIVE ancestry AS (
    SELECT p.*,0 AS depth,ARRAY[p.kind||':'||p.id::text] AS path,false AS cycle
    FROM resource_access_policies p WHERE p.kind=resource_kind AND p.id=resource_id
    UNION ALL
    SELECT p.*,a.depth+1,a.path||(p.kind||':'||p.id::text),(p.kind||':'||p.id::text)=ANY(a.path)
    FROM ancestry a JOIN resource_access_policies p ON p.kind=a."parentKind" AND p.id=a."parentId"
    WHERE a.depth<32 AND NOT a.cycle
  ), decisions AS (
    SELECT a.*,CASE WHEN depth=0 THEN requested_action
      WHEN requested_action IN ('canComment','canSteer') THEN requested_action ELSE 'canReadContent' END AS action
    FROM ancestry a
  )
  SELECT tenant IS NOT NULL AND subject_id IS NOT NULL AND subject_kind IN ('account','service','bot','run')
    AND (requested_action<>'canReadThreadTranscript' OR (resource_kind='thread' AND subject_kind='account'))
    AND requested_action=ANY(ARRAY['canReadThreadTranscript','canDiscover','canReadMetadata','canReadContent','canComment','canSteer','canApprove','canManageAccess','canTransfer','canUseCredential','canUseMachine','canViewUsage','canViewBilling'])
    AND EXISTS(SELECT 1 FROM ancestry WHERE depth=0)
    AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.cycle OR d.depth>=32 OR d."workspaceId" IS DISTINCT FROM tenant
      OR d.visibility='quarantined'
      OR (d."parentId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM resource_access_policies parent WHERE parent.kind=d."parentKind" AND parent.id=d."parentId"))
      OR NOT coalesce((
        -- Neither ownership nor sharing authorizes personal credentials,
        -- machines or a billing account. Those require their separate grants.
        -- Ownership is account-only: a bot, run or service subject needs a
        -- grant on the exact resource, like a share link. For a bot or run an
        -- ancestor passes when it is shared within the tenant or the subject
        -- holds its own grant there (below), so a private parent keeps every
        -- child closed, exactly as for an account. A service keeps its existing
        -- rule: its own explicit grant on every level, shared or not.
        (subject_kind IN ('bot','run') AND d.depth>0 AND d.visibility='shared'
          AND d.action=ANY(ARRAY['canDiscover','canReadMetadata','canReadContent','canComment','canSteer']))
        OR (subject_kind='account' AND d."ownerId"=subject_id AND d.action=ANY(ARRAY['canReadThreadTranscript','canDiscover','canReadMetadata','canReadContent','canComment','canSteer','canApprove','canManageAccess','canTransfer','canViewUsage']))
        OR (subject_kind='account' AND d.visibility='shared' AND d.action=ANY(ARRAY['canDiscover','canReadMetadata','canReadContent','canComment','canSteer']))
        OR EXISTS(SELECT 1 FROM resource_access_grants g WHERE g."resourceKind"=d.kind AND g."resourceId"=d.id
          AND g."subjectKind"=subject_kind AND g."subjectId"=subject_id
          -- The named transcript bit lasts until explicit revocation; an older broad grant on the same row keeps its own expiry.
          AND (d.action='canReadThreadTranscript' OR g."expiresAt" IS NULL OR g."expiresAt">statement_timestamp())
          AND (d.action=ANY(g.capabilities) OR (d.action IN ('canDiscover','canReadMetadata') AND 'canReadContent'=ANY(g.capabilities))))
      ),false));
$$;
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
    -- A mixed row can lose one of its established scopes without deleting
    -- the other. Just like a DELETE, these exact reductions must also work
    -- during account/workspace freeze. Nothing here issues or renews a grant.
    IF TG_OP='UPDATE' AND OLD."resourceKind"='thread' AND OLD."subjectKind"='account'
      AND 'canReadThreadTranscript'=ANY(OLD.capabilities)
      AND (NEW."resourceKind",NEW."resourceId",NEW."subjectKind",NEW."subjectId",NEW."createdAt")
        IS NOT DISTINCT FROM (OLD."resourceKind",OLD."resourceId",OLD."subjectKind",OLD."subjectId",OLD."createdAt")
      AND ((NEW.capabilities=array_remove(OLD.capabilities,'canReadThreadTranscript') AND NEW."expiresAt" IS NOT DISTINCT FROM OLD."expiresAt")
        OR (cardinality(array_remove(OLD.capabilities,'canReadThreadTranscript'))>0
          AND NEW.capabilities=ARRAY['canReadThreadTranscript']::text[] AND NEW."expiresAt" IS NULL)) THEN
      RETURN NEW;
    END IF;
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

COMMIT;
