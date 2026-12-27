-- migrate: reviewed-data #3932 Add a partial recovery index to the existing delivery queue without rewriting its rows.
-- target: MIKKA_DATABASE_URL

ALTER TABLE thread_queued_messages ADD COLUMN "nextSystemAttemptAt" timestamptz;
CREATE INDEX thread_queued_messages_system_recovery ON thread_queued_messages ("nextSystemAttemptAt", "runId")
WHERE "systemEvent" IS NOT NULL AND status IN ('queued','delivering');
