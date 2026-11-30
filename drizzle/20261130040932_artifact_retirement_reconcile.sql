-- target: MIKKA_DATABASE_URL

-- Only the artifact deletion transaction marks a key for this cleanup.
-- Existing untyped records also include in-flight avatar uploads.
ALTER TABLE account_storage_retirements ADD COLUMN "artifactRetryAt" timestamptz;
CREATE INDEX account_artifact_retirements_due_idx
  ON account_storage_retirements ("artifactRetryAt", "userId", "storageKey")
  WHERE "artifactRetryAt" IS NOT NULL;
