-- migrate: reviewed-data #4695 Add nullable metering fields and a partial delivery index. Existing payers and usage rows remain unbound and unchanged.
-- target: MIKKA_DATABASE_URL
-- Bind a payer only after verifying its customer and non-collecting usage contract.
ALTER TABLE workspace_billing ADD COLUMN "metronomeCustomerId" uuid UNIQUE,
  ADD COLUMN "metronomeContractId" uuid UNIQUE,
  ADD CONSTRAINT metronome_payer_pair CHECK (("metronomeCustomerId" IS NULL) = ("metronomeContractId" IS NULL));
-- A receipt owns its immutable destination, quantities and delivery deadline.
ALTER TABLE hosted_usage
  ADD COLUMN "metronomeCustomerId" uuid,
  ADD COLUMN "metronomeContractId" uuid,
  ADD COLUMN "metronomeDimensions" jsonb,
  ADD COLUMN "metronomeDueAt" timestamptz,
  ADD COLUMN "metronomeIngestedAt" timestamptz,
  ADD COLUMN "metronomeRejectedStatus" smallint;
CREATE INDEX hosted_usage_metronome_due_idx ON hosted_usage ("metronomeDueAt",id)
  WHERE "metronomeDueAt" IS NOT NULL;
