-- migrate: reviewed-data #4389 Permit a new standalone Thread to retain an externally verified PR in the existing publication store. Historical Task receipts are not guessed, rebound, or deleted.
-- target: MIKKA_DATABASE_URL
ALTER TABLE run_publications ADD COLUMN thread_id uuid REFERENCES threads(id) ON DELETE CASCADE;
ALTER TABLE run_publications ADD CONSTRAINT run_publications_has_owner CHECK ("issueId" IS NOT NULL OR thread_id IS NOT NULL) NOT VALID;
ALTER TABLE run_publications VALIDATE CONSTRAINT run_publications_has_owner;
ALTER TABLE run_publications ALTER COLUMN "issueId" DROP NOT NULL;
