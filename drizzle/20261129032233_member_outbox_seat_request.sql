-- target: DATABASE_URL
-- migrate: reviewed-data #3536 persist a frozen provider request on the existing member outbox

-- A provider request survives a worker crash without changing its parameters
-- or idempotency key. Existing lifecycle rows remain readable and retryable.
ALTER TABLE mikka_governance_member_outbox ADD COLUMN "seatRequest" jsonb;
