-- target: DATABASE_URL

-- A provider request survives a worker crash without changing its parameters
-- or idempotency key. Existing lifecycle rows remain readable and retryable.
ALTER TABLE mikka_governance_member_outbox ADD COLUMN "seatRequest" jsonb;
