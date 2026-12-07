-- migrate: reviewed-data #4251 Track durable per-seat billing sync convergence on the existing member outbox without adding a second queue (fixes #3531).
-- target: DATABASE_URL
SET LOCAL lock_timeout = '5s';

ALTER TABLE mikka_governance_member_outbox
  DROP CONSTRAINT IF EXISTS mikka_governance_member_outbox_operation_check;

ALTER TABLE mikka_governance_member_outbox
  ADD CONSTRAINT mikka_governance_member_outbox_operation_check
  CHECK (operation IN ('suspend', 'restore', 'seat_sync'));

ALTER TABLE mikka_governance_member_outbox
  ADD COLUMN IF NOT EXISTS "seatSyncedAt" timestamptz,
  ADD COLUMN IF NOT EXISTS "seatSyncAttemptAt" timestamptz;

UPDATE mikka_governance_member_outbox
  SET "seatSyncedAt" = "deliveredAt"
  WHERE "deliveredAt" IS NOT NULL AND "seatSyncedAt" IS NULL;

CREATE INDEX IF NOT EXISTS mikka_governance_member_outbox_seat_pending_idx
  ON mikka_governance_member_outbox ("seatSyncAttemptAt", "createdAt")
  WHERE "seatSyncedAt" IS NULL;
