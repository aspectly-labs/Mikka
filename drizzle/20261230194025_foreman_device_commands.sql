-- target: MIKKA_DATABASE_URL
-- migrate: contract #5171 The pre-release device Foreman has no polling clients after the server and daemon cutover.
-- Device presence comes from the existing gateway session. An assigned turn
-- stays bound to the device credential that advertised the selected model.
ALTER TABLE device_foremen ADD COLUMN token_id uuid, DROP COLUMN seen_at;
ALTER TABLE factory_thread_turns RENAME COLUMN lease_token_id TO execution_token_id;
ALTER TABLE factory_thread_turns DROP COLUMN lease_until;
