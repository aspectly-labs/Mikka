-- target: DATABASE_URL
-- migrate: reviewed-data #3536 separate lifecycle and billing completion while preserving legacy readers

-- Preserve the lifecycle field understood by older releases. They may ACK
-- revocation, but cannot ACK or erase the independent billing stage.
ALTER TABLE mikka_governance_member_outbox
  ADD COLUMN "billingAccountWorkspaceId" uuid,
  ADD COLUMN "billingDeliveredAt" timestamptz,
  ADD COLUMN "billingLastAttemptAt" timestamptz;

-- Historical completed rows retain their completed state. An unresolved
-- request, including one consumed by an older lifecycle reader, stays pending.
UPDATE mikka_governance_member_outbox SET "billingDeliveredAt"="deliveredAt"
  WHERE "deliveredAt" IS NOT NULL AND "seatRequest" IS NULL;
UPDATE mikka_governance_member_outbox
  SET "billingAccountWorkspaceId"=("seatRequest"->>'accountWorkspaceId')::uuid
  WHERE "seatRequest" IS NOT NULL;

ALTER TABLE mikka_governance_member_outbox
  DROP CONSTRAINT mikka_governance_member_outbox_operation_check,
  ADD CONSTRAINT mikka_governance_member_outbox_operation_check
    CHECK (operation IN ('suspend','restore','seat_sync')),
  ADD CONSTRAINT mikka_governance_member_outbox_seat_lifecycle_check
    CHECK (operation <> 'seat_sync' OR ("deliveredAt" IS NOT NULL AND "billingAccountWorkspaceId" IS NOT NULL));
CREATE INDEX mikka_governance_member_outbox_billing_idx
  ON mikka_governance_member_outbox ("billingDeliveredAt","billingAccountWorkspaceId","createdAt");
