-- migrate: reviewed-data #3654 Add tenant-local authorization epochs for long-running readers; existing ACL rows are not rewritten and only future restrictive writes receive epoch counters.
-- target: MIKKA_DATABASE_URL
-- Export and other long-running authorized readers need a tenant-local
-- authorization epoch. The epoch is not a second ACL policy: restrictive
-- resource-access writes already flow through resource_access_policies and
-- resource_access_grants; these counters only make their commit boundaries
-- observable without retaining resource identifiers in reader memory.
CREATE TABLE resource_access_workspace_epochs (
  "workspaceId" uuid PRIMARY KEY,
  epoch bigint NOT NULL CHECK (epoch > 0),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE resource_access_events ADD COLUMN "workspaceEpoch" bigint;
CREATE INDEX resource_access_events_workspace_epoch_idx
  ON resource_access_events("workspaceId","workspaceEpoch")
  WHERE "workspaceEpoch" IS NOT NULL;

CREATE FUNCTION mikka_resource_access_epoch_tick(tenant uuid) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE value bigint;
BEGIN
  IF tenant IS NULL THEN RETURN NULL; END IF;
  INSERT INTO resource_access_workspace_epochs("workspaceId",epoch,"updatedAt") VALUES(tenant,1,clock_timestamp())
    ON CONFLICT("workspaceId") DO UPDATE SET epoch=resource_access_workspace_epochs.epoch+1,"updatedAt"=clock_timestamp()
    RETURNING epoch INTO value;
  RETURN value;
END;
$$;

CREATE OR REPLACE FUNCTION mikka_resource_acl_policy_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous jsonb := '{}'::jsonb; epoch bigint := NULL;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.kind,NEW.id) IS DISTINCT FROM (OLD.kind,OLD.id) OR (OLD."workspaceId" IS NOT NULL AND NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId") THEN
      RAISE EXCEPTION 'resource_scope_immutable' USING ERRCODE='23514';
    END IF;
    NEW.revision := OLD.revision+1;
    NEW."updatedAt" := clock_timestamp();
    previous := jsonb_build_object('previousOwnerId',OLD."ownerId",'previousVisibility',OLD.visibility,'previousParentKind',OLD."parentKind",'previousParentId',OLD."parentId");
    -- Revision-only bumps are the grant trigger's row lease, not an authority
    -- change. Ownership, visibility, ancestry and initial tenant binding are.
    IF NEW."ownerId" IS DISTINCT FROM OLD."ownerId"
      OR NEW.visibility IS DISTINCT FROM OLD.visibility
      OR NEW."parentKind" IS DISTINCT FROM OLD."parentKind"
      OR NEW."parentId" IS DISTINCT FROM OLD."parentId"
      OR NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" THEN
      epoch := mikka_resource_access_epoch_tick(NEW."workspaceId");
    END IF;
  END IF;
  INSERT INTO resource_access_events("resourceKind","resourceId","workspaceId","actorId","ownerId",revision,source,action,detail,"workspaceEpoch")
  VALUES(NEW.kind,NEW.id,NEW."workspaceId",coalesce(nullif(current_setting('mikka.acl_actor',true),''),'system'),NEW."ownerId",NEW.revision,
    coalesce(nullif(current_setting('mikka.acl_source',true),''),'resource_registration'),lower(TG_OP),
    previous||jsonb_build_object('visibility',NEW.visibility,'ownerId',NEW."ownerId",'parentKind',NEW."parentKind",'parentId',NEW."parentId",'provenance',NEW.provenance),epoch);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION mikka_resource_acl_policy_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE epoch bigint;
BEGIN
  epoch := mikka_resource_access_epoch_tick(OLD."workspaceId");
  INSERT INTO resource_access_events("resourceKind","resourceId","workspaceId","actorId","ownerId",revision,source,action,detail,"workspaceEpoch")
  VALUES(OLD.kind,OLD.id,OLD."workspaceId",coalesce(nullif(current_setting('mikka.acl_actor',true),''),'system'),OLD."ownerId",OLD.revision,
    coalesce(nullif(current_setting('mikka.acl_source',true),''),'source_deleted'),'delete',jsonb_build_object('visibility',OLD.visibility,'ownerId',OLD."ownerId"),epoch);
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION mikka_resource_acl_grant_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item record; policy record; epoch bigint := NULL;
BEGIN
  IF TG_OP='DELETE' THEN item:=OLD; ELSE item:=NEW; END IF;
  -- Direct SQL grant writers participate in the same lease as application
  -- writers. A revocation cannot commit during an authorized content write.
  UPDATE resource_access_policies SET revision=revision WHERE kind=item."resourceKind" AND id=item."resourceId" RETURNING * INTO policy;
  -- Grant insertion can only widen authority. Updates and deletions may narrow
  -- it, so they advance the tenant epoch atomically with their audit event.
  IF TG_OP IN ('UPDATE','DELETE') THEN epoch := mikka_resource_access_epoch_tick(policy."workspaceId"); END IF;
  INSERT INTO resource_access_events("resourceKind","resourceId","workspaceId","actorId","ownerId",revision,source,action,detail,"workspaceEpoch")
  VALUES(item."resourceKind",item."resourceId",policy."workspaceId",coalesce(nullif(current_setting('mikka.acl_actor',true),''),'system'),policy."ownerId",coalesce(policy.revision,1),
    coalesce(nullif(current_setting('mikka.acl_source',true),''),'resource_registration'),'grant_'||lower(TG_OP),
    jsonb_build_object('subjectKind',item."subjectKind",'subjectId',item."subjectId",'capabilities',item.capabilities,'expiresAt',item."expiresAt"),epoch);
  RETURN item;
END;
$$;

-- Group membership is the owning authorization policy for group attachments.
-- Leaving a group narrows read authority but writes no resource ACL event, so
-- it participates in the same tenant epoch. Joining/rejoining only widens it.
CREATE FUNCTION mikka_conversation_member_access_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE member_conversation uuid; tenant uuid; narrowed boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    member_conversation:=OLD."conversationId"; narrowed:=true;
  ELSE
    member_conversation:=NEW."conversationId";
    narrowed:=OLD."leftAt" IS NULL AND NEW."leftAt" IS NOT NULL;
  END IF;
  IF NOT narrowed THEN RETURN COALESCE(NEW,OLD); END IF;
  SELECT c."workspaceId" INTO tenant FROM conversations c WHERE c.id=member_conversation;
  PERFORM mikka_resource_access_epoch_tick(tenant);
  RETURN COALESCE(NEW,OLD);
END;
$$;
CREATE TRIGGER conversation_member_access_epoch_delete AFTER DELETE ON conversation_members
  FOR EACH ROW EXECUTE FUNCTION mikka_conversation_member_access_epoch();
CREATE TRIGGER conversation_member_access_epoch_update AFTER UPDATE OF "leftAt" ON conversation_members
  FOR EACH ROW EXECUTE FUNCTION mikka_conversation_member_access_epoch();
