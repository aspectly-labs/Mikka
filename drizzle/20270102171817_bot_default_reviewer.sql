-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5177 Adds nullable bots."defaultReviewerId" column and extends bots_distinct_workers CHECK constraint; modifies zero existing rows.

-- A Bot's Reviewer is independent of its Implementer and Planner. Preserve a
-- disabled Worker's ID until the owner changes the assignment.
ALTER TABLE bots
  ADD COLUMN "defaultReviewerId" uuid,
  DROP CONSTRAINT bots_distinct_workers,
  ADD CONSTRAINT bots_distinct_workers CHECK (
    "defaultPlannerId" <> "defaultProfileId"
    AND "defaultReviewerId" <> "defaultProfileId"
    AND "defaultReviewerId" <> "defaultPlannerId"
  );
