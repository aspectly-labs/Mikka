import { z } from 'zod'
import { mailboxAck, mailboxSend } from '@mikka/protocol/mailbox'
import { MailboxError } from './mailbox-error'
import type { MailboxActor, SessionMailbox } from './session-mailbox'

const personalMailboxRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('send'), ...mailboxSend.shape }).strict(),
  z.object({ action: z.literal('ack'), ...mailboxAck.shape }).strict(),
  z.object({ action: z.enum(['recipients', 'inbox', 'sent']) }).strict(),
])
export type MailboxToolRequest = z.infer<typeof personalMailboxRequest>

/** Only the parsed action selects the host's grant. Identity never comes from request JSON. */
export async function personalMailboxAction(
  input: unknown,
  resolve: (action: MailboxToolRequest['action']) => Promise<{ store: SessionMailbox; actor: MailboxActor }>,
  wakeAfterSend: (userId: string) => Promise<void>,
): Promise<{ status: number; body: unknown }> {
  const parsed = personalMailboxRequest.safeParse(input)
  if (!parsed.success) return { status: 400, body: { error: 'Invalid mailbox request' } }
  const request = parsed.data
  try {
    const { store, actor } = await resolve(request.action)
    if (request.action === 'send') {
      const body = await store.send(actor, request)
      await wakeAfterSend(actor.userId)
      return { status: 200, body }
    }
    const body = request.action === 'ack' ? await store.ack(actor, request.ids) : await store[request.action](actor)
    return { status: 200, body }
  } catch (error) {
    if (error instanceof MailboxError) return { status: error.status, body: { error: error.message, ...(error.commitState ? { commitState: error.commitState } : {}) } }
    throw error
  }
}
