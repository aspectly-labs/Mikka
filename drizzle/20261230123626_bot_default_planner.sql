-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5171 Adds nullable bots."defaultPlannerId" column and distinct-worker CHECK constraint; modifies zero existing rows.

-- A Bot's Planner is independent of its existing Implementer. Preserve a
-- disabled Worker's ID until the owner changes the assignment.
ALTER TABLE bots
  ADD COLUMN "defaultPlannerId" uuid,
  ADD CONSTRAINT bots_distinct_workers CHECK ("defaultPlannerId" <> "defaultProfileId");
