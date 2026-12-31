-- Runs read by the real history resolver in the isolated ledger tests.
CREATE TABLE threads (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL, owner_id text, issue_id uuid
);
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY, "userId" text NOT NULL, "workspaceId" uuid NOT NULL, "issueId" uuid,
  kind text NOT NULL DEFAULT 'implement', "createdAt" timestamptz NOT NULL DEFAULT now(), status text NOT NULL, thread_id uuid REFERENCES threads(id) ON DELETE SET NULL,
  "retryOf" uuid, "continuesRunId" uuid, "questionContinuation" jsonb
);
CREATE TABLE factory_tasks (
  id uuid PRIMARY KEY, "userId" text NOT NULL, "workspaceId" uuid NOT NULL, "issueId" uuid
);
CREATE TABLE factory_attempts (
  "taskId" uuid REFERENCES factory_tasks(id), "runId" uuid UNIQUE, "candidateId" uuid,
  position integer NOT NULL, stage text NOT NULL, status text NOT NULL
);
CREATE TABLE workspace_billing (
  "workspaceId" uuid PRIMARY KEY, "billingModel" text, "billingExpiresAt" timestamptz,
  "overageEnabled" boolean, "overageMonthlyCapPoints" integer
);
