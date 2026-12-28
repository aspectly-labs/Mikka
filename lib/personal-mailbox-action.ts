import { z } from 'zod'
import { mailboxAck, mailboxSend } from '@mikka/protocol/mailbox'
import { MailboxError } from './mailbox-error'

const personalMailboxRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send'), ...mailboxSend.shape }).strict(),
  z.object({ action: z.literal('ack'), ...mailboxAck.shape }).strict(),
  z.object({ action: z.enum(['recipients', 'inbox', 'sent']) }).strict(),
])
export type MailboxToolRequest = z.infer<typeof personalMailboxRequest>

/** Only the parsed action selects the host's grant. Identity never comes from request JSON. */
export async function personalMailboxAction(
  input: unknown,
  execute: (command: MailboxToolRequest) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const parsed = personalMailboxRequest.safeParse(input)
  if (!parsed.success) return { status: 400, body: { error: 'Invalid mailbox request' } }
  if (signal?.aborted) return { status: 403, body: { error: 'Mailbox authorization cancelled' } }
  try {
    return { status: 200, body: await execute(parsed.data) }
  } catch (error) {
    if (error instanceof MailboxError) return { status: error.status, body: { error: error.message, ...(error.commitState ? { commitState: error.commitState } : {}) } }
    throw error
  }
}
