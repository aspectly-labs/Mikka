/** Columns read by the real history resolver in the isolated ledger schemas. */
export const ledgerThreadSchema = `CREATE TABLE agent_runs (
  id uuid PRIMARY KEY, "userId" text NOT NULL, "workspaceId" uuid NOT NULL, "issueId" uuid,
  "createdAt" timestamptz NOT NULL DEFAULT now(), status text NOT NULL, thread_id uuid,
  "retryOf" uuid, "continuesRunId" uuid, "questionContinuation" jsonb
)`
