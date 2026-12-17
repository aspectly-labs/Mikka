-- migrate: reviewed-data #4393 Adds a display-only message marker with a constant false default; no existing message rows are rewritten.
-- target: MIKKA_DATABASE_URL
ALTER TABLE run_messages ADD COLUMN "collaborationNote" boolean NOT NULL DEFAULT false;
