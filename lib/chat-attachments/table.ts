import { integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import type { FileRow } from './content'

// Shared Drizzle table handle for chat_attachments so readers, writers, and
// account-deletion sweeps reference the schema symbol instead of raw table names.
export const chatAttachments = pgTable('chat_attachments', {
  id: uuid().notNull(),
  userId: text().notNull(),
  foremanDraftId: uuid(),
  foremanThreadId: uuid(),
  workspaceId: uuid(),
  botId: uuid(),
  conversationId: uuid(),
  runId: uuid(),
  name: text().notNull(),
  mediaType: text().notNull(),
  size: integer().notNull(),
  state: text().$type<FileRow['state']>().notNull().default('uploading'),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  uploadKey: text(),
  storageKey: text(),
  textContent: text(),
  uploadExpiresAt: timestamp({ withTimezone: true }),
  usedAt: timestamp({ withTimezone: true }),
  removedAt: timestamp({ withTimezone: true }),
})
