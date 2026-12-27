-- migrate: reviewed-data #4224 (refs #4072) Change agent_runs."issueId" foreign key from ON DELETE CASCADE to ON DELETE SET NULL so deleting a Task preserves Thread runs and history; catalog-only constraint swap with NOT VALID + VALIDATE CONSTRAINT to avoid blocking agent_runs writes, modifies zero existing rows.
-- target: MIKKA_DATABASE_URL

-- Stage 3 of ADR 2026-12-06-1325-product-architecture-subtraction.md (#4072 A03):
-- Decouple Task deletion from Thread/Run lifecycle by replacing ON DELETE CASCADE
-- with ON DELETE SET NULL on agent_runs."issueId".

ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS "agent_runs_issueId_fkey";
ALTER TABLE agent_runs ADD CONSTRAINT "agent_runs_issueId_fkey"
  FOREIGN KEY ("issueId") REFERENCES issues(id) ON DELETE SET NULL NOT VALID;
ALTER TABLE agent_runs VALIDATE CONSTRAINT "agent_runs_issueId_fkey";
