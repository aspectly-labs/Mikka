-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #4066 Use existing Turn messages for display-only named collaboration; no row backfill.
ALTER TABLE run_messages ADD COLUMN "collaborationNote" boolean NOT NULL DEFAULT false;
