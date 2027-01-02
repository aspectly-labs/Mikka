-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #5225 Add two nullable attachment routing columns, a consistency check and a partial index. Existing attachment rows remain unchanged.

-- A New chat draft has no thread until the first accepted send. Replies
-- already know their destination. Neither belongs to the Bot chat history.
ALTER TABLE chat_attachments
  ADD COLUMN "foremanDraftId" uuid,
  ADD COLUMN "foremanThreadId" uuid,
  ADD CONSTRAINT foreman_attachment_target CHECK (
    ("foremanDraftId" IS NULL AND "foremanThreadId" IS NULL) OR
    ("foremanDraftId" IS NOT NULL AND "botId" IS NOT NULL AND ("usedAt" IS NULL OR "foremanThreadId" IS NOT NULL))
  );
CREATE INDEX chat_attachments_foreman_thread ON chat_attachments ("foremanThreadId")
  WHERE "foremanThreadId" IS NOT NULL;
