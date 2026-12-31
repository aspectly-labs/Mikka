-- target: MIKKA_DATABASE_URL
-- An approval owns its reviewed text. Never reconstruct an old decision from
-- today's planner report, which can be edited or removed independently.
ALTER TABLE factory_spec_approvals ADD COLUMN IF NOT EXISTS specification jsonb;
