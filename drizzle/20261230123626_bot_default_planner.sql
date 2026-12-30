-- target: MIKKA_DATABASE_URL

-- A Bot's Planner is independent of its existing Implementer. Preserve a
-- disabled Worker's ID until the owner changes the assignment.
ALTER TABLE bots
  ADD COLUMN "defaultPlannerId" uuid,
  ADD CONSTRAINT bots_distinct_workers CHECK ("defaultPlannerId" <> "defaultProfileId");
