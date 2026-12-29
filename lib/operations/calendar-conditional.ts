import type { ComposioActionClient } from '../composio-actions'
import { OperationError } from './write-error'

/** A single account-pinned delete with the provider's atomic ETag check.
 * The caller holds its authorization lease and supplies the final send fence. */
export async function deleteCalendarEvent(client: ComposioActionClient, input: {
  ownerId: string; accountId: string; eventId: string; ifMatch: string
  sendUpdates: 'none' | 'all' | 'externalOnly'
  signal: AbortSignal; beforeSend: () => Promise<void>
}) {
  input.signal.throwIfAborted()
  if (!input.ifMatch || input.ifMatch === '*') throw new OperationError('integrationConditionalWriteUnavailable')
  await input.beforeSend()
  input.signal.throwIfAborted()
  const result = await client.tools.proxyExecute({
    endpoint: `/calendars/primary/events/${encodeURIComponent(input.eventId)}`,
    method: 'DELETE', userId: input.ownerId, connectedAccountId: input.accountId,
    parameters: [{ in: 'header', name: 'If-Match', value: input.ifMatch }, { in: 'query', name: 'sendUpdates', value: input.sendUpdates }],
  }, { signal: input.signal })
  if (result.status !== 204) throw new OperationError('operationUncertain')
}
