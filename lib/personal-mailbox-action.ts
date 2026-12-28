import { z } from 'zod'
import { mailboxAck, mailboxSend } from '@mikka/protocol/mailbox'
import { MailboxError } from './mailbox-error'

const personalMailboxRequest = z.discriminatedUnion('action', [
  // Match PostgreSQL UUIDs for address comparisons, replay and advisory locks.
  mailboxSend.extend({ action: z.literal('send') }).transform(({ to, key, replyTo, ...command }) => ({
    ...command, to: to.toLowerCase(), key: key.toLowerCase(), ...(replyTo && { replyTo: replyTo.toLowerCase() }),
  })),
  z.object({ action: z.literal('ack'), ...mailboxAck.shape }).strict(),
  z.object({ action: z.enum(['recipients', 'inbox', 'sent']) }).strict(),
])
export type MailboxToolRequest = z.infer<typeof personalMailboxRequest>

/** Only the parsed action selects the host's grant. Identity never comes from request JSON. */
export async function personalMailboxAction(
  input: unknown,
  execute: (command: MailboxToolRequest) => Promise<unknown>,
): Promise<{ status: number; body: unknown }> {
  const parsed = personalMailboxRequest.safeParse(input)
  if (!parsed.success) return { status: 400, body: { error: 'Invalid mailbox request' } }
  try {
    return { status: 200, body: await execute(parsed.data) }
  } catch (error) {
    if (error instanceof MailboxError) return { status: error.status, body: { error: error.message, ...(error.commitState ? { commitState: error.commitState } : {}) } }
    throw error
  }
}
