-- target: MIKKA_DATABASE_URL

-- Keep selected source out of chat history and message reference parsing.
ALTER TABLE run_messages ADD COLUMN IF NOT EXISTS "fileContext" jsonb;
