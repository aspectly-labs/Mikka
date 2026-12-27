import { z } from 'zod'
import { mailboxInputs, type MailboxToolName } from '@mikka/protocol/mailbox'

const id = z.string().min(1).max(256)
const toolId = z.string().min(1).max(128)
const mailboxToolNames = Object.keys(mailboxInputs) as [MailboxToolName, ...MailboxToolName[]]

// The existing host principal carries scope. These are the frozen turn's
// discovery inputs. Execution still resolves and checks its own authority.
export const productCatalogueOperation = z.strictObject({
  operation: z.literal('catalogue'),
  version: z.literal(1),
  sessionId: id,
  turnId: id,
  policy: z.strictObject({
    effectiveTools: z.array(toolId).max(256),
    mailboxTools: z.array(z.enum(mailboxToolNames)).max(mailboxToolNames.length),
  }).nullable(),
  runtime: z.strictObject({
    harness: z.string().min(1).max(64),
    model: id.nullable(),
    managed: z.boolean(),
  }),
})

export type ProductCatalogueOperation = z.infer<typeof productCatalogueOperation>

export const productCatalogueResult = z.strictObject({
  version: z.literal(1),
  entries: z.array(z.strictObject({
    name: toolId,
    description: z.string(),
    inputSchema: z.record(z.string(), z.json()),
    needsApprovalReview: z.boolean().optional(),
  })).max(256),
})
