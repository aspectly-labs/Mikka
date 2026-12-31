-- target: MIKKA_DATABASE_URL

-- A terminal direct turn has its own display diff. Historical recovery
-- patches are cumulative and cannot safely be used to infer this baseline.
ALTER TABLE run_checkpoints
  ADD COLUMN "turnPatch" bytea,
  ADD COLUMN "turnSummary" jsonb;
