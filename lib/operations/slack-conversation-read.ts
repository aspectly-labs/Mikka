import { z } from 'zod'
import type { ComposioActionClient } from '../composio-actions'
import { OperationError } from './write-error'
import { channelSnapshot } from './write-target'

/** Bump this adapter contract when the stored snapshot changes. */
const SLACK_CONVERSATION_READ_CONTRACT = 'slack-conversations-info-v1'
const response = z.object({ ok: z.literal(true), channel: z.unknown() })

export async function readSlackConversation(client: ComposioActionClient, ownerId: string, accountId: string, channel: unknown) {
  const result = await client.tools.proxyExecute({
    endpoint: '/conversations.info', method: 'GET', userId: ownerId, connectedAccountId: accountId,
    parameters: [{ in: 'query', name: 'channel', value: String(channel) }],
  })
  const parsed = response.safeParse(result.data)
  if (result.status !== 200 || !parsed.success) throw new OperationError('integrationTargetUnavailable')
  return { ...channelSnapshot(parsed.data.channel, channel), readContract: SLACK_CONVERSATION_READ_CONTRACT }
}
