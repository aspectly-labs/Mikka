-- migrate: reviewed-data #3654 Backfill canonical private chat ACL rows for existing coordinator bindings so legacy NULL-bot history remains owner-visible without grants or visibility widening.
-- target: MIKKA_DATABASE_URL
-- coordinator_bots is the owning binding for a person's Coordinator chat.
-- Messages migrated from the historical NULL botId form must be authorized by
-- the same canonical chat resource even when no coordinator_sessions row has
-- been opened yet.
CREATE FUNCTION mikka_resource_acl_register_coordinator_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
    VALUES('chat',mikka_chat_resource_id(NEW."ownerId",NEW."botId"),NEW."workspaceId",NEW."ownerId",'private','created')
    ON CONFLICT(kind,id) DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER resource_acl_register_coordinator_chat AFTER INSERT ON coordinator_bots
  FOR EACH ROW EXECUTE FUNCTION mikka_resource_acl_register_coordinator_chat();

INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
SELECT 'chat',mikka_chat_resource_id(c."ownerId",c."botId"),c."workspaceId",c."ownerId",'private','legacy_private'
FROM coordinator_bots c JOIN bots b ON b.id=c."botId" AND b."workspaceId"=c."workspaceId" AND b."ownerId"=c."ownerId"
ON CONFLICT(kind,id) DO NOTHING;
