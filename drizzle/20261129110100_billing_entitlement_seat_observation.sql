-- migrate: reviewed-data #3536 Preserve verified per-seat provider observations for durable receipt delivery.
ALTER TABLE billing_entitlement_outbox ADD COLUMN IF NOT EXISTS "seatObservation" jsonb;
