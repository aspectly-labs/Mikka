-- migrate: reviewed-data #4929 Preserve publication custody through an optional Task deletion.
-- target: MIKKA_DATABASE_URL
-- The immutable original Task UUID still identifies provider markers and the
-- original receipt. The Run foreign key remains the lifetime owner.
ALTER TABLE run_publications DROP CONSTRAINT IF EXISTS "run_publications_issueId_fkey";
