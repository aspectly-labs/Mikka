-- target: MIKKA_DATABASE_URL

-- A Factory's label is independent of its agent's name and handle.
-- NULL follows the authorized workspace name, which lives in the workspace DB.
ALTER TABLE bots ADD COLUMN "factoryName" text;

-- Keep user-named Factories, even one literally named "Coordinator" that
-- became the default route. Only the original onboarding seed inherits.
UPDATE bots b SET "factoryName" = b.name
WHERE b.name <> 'Coordinator' OR NOT EXISTS (
  SELECT 1 FROM coordinator_bots c
  WHERE c."botId" = b.id AND c."ownerId" = b."ownerId" AND c."workspaceId" = b."workspaceId"
);
