-- target: MIKKA_DATABASE_URL
-- migrate: contract #4859 after #3392 revoked and fenced all grants; verified empty before DROP RESTRICT
-- Rollback only if required: run the original CREATE in 20261104003000, then reinstate
-- personal_mcp_workspace_shares_retired CHECK (false) in the same transaction. Never restore grants.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $retire$ BEGIN
  IF to_regclass('public.personal_mcp_workspace_shares') IS NULL THEN RETURN; END IF;
  LOCK TABLE public.personal_mcp_workspace_shares IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.personal_mcp_workspace_shares'::regclass
      AND conname='personal_mcp_workspace_shares_retired' AND contype='c' AND convalidated
      AND pg_get_expr(conbin,conrelid)='false'
  ) OR EXISTS (SELECT 1 FROM public.personal_mcp_workspace_shares) THEN
    RAISE EXCEPTION 'unproven sharing retirement: expected the verified empty, closed table';
  END IF;
  DROP TABLE public.personal_mcp_workspace_shares RESTRICT;
END $retire$;
COMMIT;
