-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #3747 Widen model_api_keys_protocol_check to include openai_responses and gemini and add nullable "customHeaders" jsonb; additive and idempotent, modifies zero existing rows.

-- Expand custom API key protocol support to include OpenAI Responses API and
-- Google Gemini, and add optional validated custom HTTP headers for custom
-- providers. Additive and idempotent: existing rows remain valid without
-- backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE model_api_keys DROP CONSTRAINT IF EXISTS model_api_keys_protocol_check;
ALTER TABLE model_api_keys ADD CONSTRAINT model_api_keys_protocol_check
  CHECK (protocol IN ('anthropic', 'openai', 'openai_responses', 'gemini'));
ALTER TABLE model_api_keys ADD COLUMN IF NOT EXISTS "customHeaders" jsonb;
COMMIT;
