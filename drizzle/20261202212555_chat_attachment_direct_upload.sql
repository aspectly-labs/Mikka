-- migrate: reviewed-data #3765 Widen the attachment size check and allow immutable R2 version keys; all existing rows remain valid and no rows are rewritten.
SET LOCAL lock_timeout = '5s';

-- The previous validated checks were stricter. Enforce these on new writes
-- without scanning existing attachment rows under the exclusive DDL lock.
ALTER TABLE chat_attachments
  DROP CONSTRAINT chat_attachments_size_check,
  ADD CONSTRAINT chat_attachments_size_check CHECK (size > 0 AND size <= 104857600) NOT VALID,
  DROP CONSTRAINT chat_attachment_storage,
  ADD CONSTRAINT chat_attachment_storage CHECK (
    state <> 'ready' OR (
      num_nonnulls("storageKey", "inlineData") = 1 AND
      (sha256 IS NOT NULL OR ("storageKey" IS NOT NULL AND "storageKey" ~ '/etag-[a-f0-9]{32}$'))
    )
  ) NOT VALID;
