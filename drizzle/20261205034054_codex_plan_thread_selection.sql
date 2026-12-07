-- target: MIKKA_DATABASE_URL

ALTER TABLE agent_runs ADD COLUMN "codexPlanEnabled" boolean NOT NULL DEFAULT false;
