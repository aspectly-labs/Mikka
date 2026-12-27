import { z } from 'zod'
import { CHAT_FILE_MAX_COUNT } from '@mikka/protocol/chat-attachments'

export const eveAttachmentOperation = z.object({
  operation: z.literal('validateChatAttachments'),
  version: z.literal(1),
  sessionId: z.string().min(1).max(256),
  fileIds: z.array(z.uuid().transform(value => value.toLowerCase())).min(1).max(CHAT_FILE_MAX_COUNT)
    .refine(ids => new Set(ids).size === ids.length),
}).strict()

export const eveAttachmentResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('validated') }).strict(),
  z.object({ status: z.literal('rejected'), code: z.enum(['notFound', 'tooLong', 'tooMany']) }).strict(),
])
