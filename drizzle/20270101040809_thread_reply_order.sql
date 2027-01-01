-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5228 Add nullable queue positions and their revision with an all-or-none check. Existing order and immutable submission receipts do not change.

-- A reply occupies its creation slot until moved. Never rewrite the admission receipt.
ALTER TABLE thread_queued_messages
  ADD COLUMN "slotAt" timestamptz,
  ADD COLUMN "slotId" uuid,
  ADD COLUMN "slotRevision" uuid,
  ADD CONSTRAINT thread_reply_slot_complete CHECK (
    num_nonnulls("slotAt","slotId","slotRevision") IN (0,3)
  );
