-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5171 Retires legacy automatic API-key quota fallback by updating user."apiKeyAfterQuota" default and existing true flags to false for explicit recovery.
-- Retire the legacy preference even for already provisioned accounts. The
-- execution path no longer reads it. Existing account rows stay intact.
ALTER TABLE "user" ALTER COLUMN "apiKeyAfterQuota" SET DEFAULT false;
UPDATE "user" SET "apiKeyAfterQuota" = false WHERE "apiKeyAfterQuota";
