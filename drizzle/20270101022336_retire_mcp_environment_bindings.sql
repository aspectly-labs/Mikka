-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5221 Disable connections previously restricted to an Environment before deleting their mappings. Credentials remain stored, and rollback does not recreate the mappings.

-- Keep the old storage readable for rollback, but fence legacy writers before
-- retiring scopes. No previously restricted credential becomes global by default.
SET LOCAL lock_timeout = '5s';
ALTER TABLE mcp_server_environments ADD CONSTRAINT mcp_bindings_retired CHECK (false) NOT VALID;
ALTER TABLE workspace_mcp_servers ADD CONSTRAINT workspace_mcp_global CHECK (environment_id IS NULL) NOT VALID;

UPDATE personal_mcp_servers SET enabled = false, revision = revision + 1
WHERE id IN (SELECT server_id FROM mcp_server_environments);
DELETE FROM mcp_server_environments WHERE server_id IS NOT NULL;

UPDATE workspace_mcp_servers SET enabled = false, revision = revision + 1, environment_id = NULL, updated_at = now()
WHERE environment_id IS NOT NULL;

ALTER TABLE mcp_server_environments VALIDATE CONSTRAINT mcp_bindings_retired;
ALTER TABLE workspace_mcp_servers VALIDATE CONSTRAINT workspace_mcp_global;
