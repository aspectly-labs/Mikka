-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #4066 Expand archive receipts for independent Work Thread heads; all existing rows remain unchanged.
ALTER TABLE task_workspace_archive_objects
  ADD COLUMN "headThreadId" uuid REFERENCES threads(id) ON DELETE SET NULL,
  ADD COLUMN "headIssueId" uuid REFERENCES issues(id) ON DELETE SET NULL,
  ADD COLUMN "headRunId" uuid,
  ADD COLUMN "headRunCreatedAt" timestamptz,
  ADD COLUMN "headEpoch" integer,
  ADD COLUMN "headOperationId" uuid,
  ADD CONSTRAINT task_workspace_archive_objects_head_fence CHECK (
    "headThreadId" IS NULL OR "headIssueId" IS NULL OR
    ("headRunId" IS NOT NULL AND "headRunCreatedAt" IS NOT NULL AND
      "headEpoch" IS NOT NULL AND "headEpoch" > 0 AND "headOperationId" IS NOT NULL)
  );

CREATE UNIQUE INDEX task_workspace_archive_objects_thread_head
  ON task_workspace_archive_objects ("scopeHash", "headThreadId")
  WHERE "headThreadId" IS NOT NULL AND "headIssueId" IS NOT NULL;
