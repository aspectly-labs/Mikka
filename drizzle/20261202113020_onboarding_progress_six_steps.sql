-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #3747 Widen user_onboarding_progress_step_check from 0..3 to 0..5 for the six onboarding steps; additive and idempotent, modifies zero existing rows.

-- Expand onboarding progress step range from 0..3 to 0..5 to match the six-step
-- first-run guide (workspace, local-agents, model, recommended, invite, plan).
-- Additive and idempotent: existing rows remain valid without backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE user_onboarding_progress DROP CONSTRAINT IF EXISTS user_onboarding_progress_step_check;
ALTER TABLE user_onboarding_progress ADD CONSTRAINT user_onboarding_progress_step_check
  CHECK (step BETWEEN 0 AND 5);
COMMIT;
