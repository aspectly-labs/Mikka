-- A browser return stays on this installation. Native callers retain a loopback plus state.
ALTER TABLE composio_connect_intents ALTER COLUMN "returnState" DROP NOT NULL;
ALTER TABLE composio_connect_intents ADD COLUMN IF NOT EXISTS "authConfigId" text;
