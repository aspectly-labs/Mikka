-- target: MIKKA_DATABASE_URL
-- Retire the legacy preference even for already provisioned accounts. The
-- execution path no longer reads it. Existing account rows stay intact.
ALTER TABLE "user" ALTER COLUMN "apiKeyAfterQuota" SET DEFAULT false;
UPDATE "user" SET "apiKeyAfterQuota" = false WHERE "apiKeyAfterQuota";
