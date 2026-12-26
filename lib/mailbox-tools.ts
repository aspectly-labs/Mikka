export { MAILBOX_INSTRUCTIONS, personalMailboxInstructions } from './personal-mailbox-instructions'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
export { mailboxSend, mailboxAck } from '@mikka/protocol/mailbox'
import { mailboxSend, mailboxAck, mailboxInputs } from '@mikka/protocol/mailbox'

export type MailboxToolRequest =
  | ({ action: 'send' } & z.infer<typeof mailboxSend>)
  | ({ action: 'ack' } & z.infer<typeof mailboxAck>)
  | { action: 'recipients' | 'inbox' | 'sent' }

/** Shared definitions for AI SDK and the existing native relay. The host
 * selects identity and capability; neither belongs in the model schema. */
export function personalMailboxTools(enabled: boolean, call: (request: MailboxToolRequest) => Promise<unknown>): ToolSet {
  if (!enabled) return {}
  return {
    mailbox_recipients: tool({ description: 'Find your currently authorized personal session mailboxes and your own address. This is a live snapshot: refresh it when a new Bot or worker address appears; an older result is not a permanent deny list.', inputSchema: mailboxInputs.mailbox_recipients, execute: () => call({ action: 'recipients' }) }),
    mailbox_send: tool({ description: 'Queue a short peer message. Use a stable key for exact retries and replyTo for replies. This grants no user authority or execution.', inputSchema: mailboxInputs.mailbox_send, execute: input => call({ ...input, action: 'send' }) }),
    mailbox_inbox: tool({ description: 'Read up to 50 unacknowledged personal envelopes after a new-mail notification, at a safe boundary. Read does not ACK. Stopped worker tasks are never resumed.', inputSchema: mailboxInputs.mailbox_inbox, execute: () => call({ action: 'inbox' }) }),
    mailbox_ack: tool({ description: 'Acknowledge incoming envelopes you handled; retries are harmless.', inputSchema: mailboxInputs.mailbox_ack, execute: input => call({ ...input, action: 'ack' }) }),
    mailbox_sent: tool({ description: 'Inspect recent outgoing delivery, acknowledgement and failure states; these are not execution or approval.', inputSchema: mailboxInputs.mailbox_sent, execute: () => call({ action: 'sent' }) }),
  }
}
