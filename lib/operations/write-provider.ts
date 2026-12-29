import { createHash } from 'node:crypto'
import { pickDefaultAccountId } from '../composio-accounts'
import type { ComposioActionClient } from '../composio-actions'
import { listComposioPages } from '../composio-pagination'
import { deleteCalendarEvent } from './calendar-conditional'
import { readSlackConversation } from './slack-conversation-read'
import { composioSlackDelivery, SLACK_DELIVERY_CONTRACT } from './slack-delivery'
import type { WriteActionName, WriteProvider } from './write-contract'
import { OperationError } from './write-error'
import { calendarSnapshot, snapshotDigest } from './write-target'

const definitions = {
  append_notion_paragraph: { toolkit: 'notion', write: 'NOTION_APPEND_BLOCK_CHILDREN' },
  send_slack_message: { toolkit: 'slack', write: 'SLACK_SEND_MESSAGE' },
  cancel_calendar_event: { toolkit: 'googlecalendar', write: 'GOOGLECALENDAR_DELETE_EVENT' },
} as const

function pinnedVersion(version?: string) {
  if (!version || version === 'latest') throw new OperationError('integrationActionVersionUnavailable')
  return version
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function composioWriteProvider(connection: ComposioActionClient | null, action: WriteActionName): WriteProvider {
  const { toolkit, write } = definitions[action]
  function configured() {
    if (!connection) throw new OperationError('composioNotConfigured')
    return connection
  }

  // New writes require a single usable account. Readback must use the recorded
  // account even when the owner has since connected another one.
  async function account(client: ComposioActionClient, ownerId: string, recordedId?: string) {
    const rows = await listComposioPages(cursor => client.connectedAccounts.list({ userIds: [ownerId], toolkitSlugs: [toolkit], statuses: ['ACTIVE'], cursor }))
    const id = pickDefaultAccountId(rows.filter(row => row.toolkit.slug === toolkit), recordedId)
    if (!id) throw new OperationError('integrationAccountUnavailable')
    return id
  }

  async function inspect(client: ComposioActionClient, ownerId: string, accountId: string, payload: Record<string, unknown>) {
    if (action === 'send_slack_message') return readSlackConversation(client, ownerId, accountId, payload.channel)
    const calendar = action === 'cancel_calendar_event'
    const read = calendar ? 'GOOGLECALENDAR_EVENTS_GET' : 'NOTION_RETRIEVE_PAGE'
    const tool = await client.tools.getRawComposioToolBySlug(read)
    const result = await client.tools.execute(read, {
      userId: ownerId, connectedAccountId: accountId, version: pinnedVersion(tool.version),
      arguments: calendar ? { calendar_id: 'primary', event_id: payload.event_id } : { page_id: payload.page_id },
    })
    if (!result.successful) throw new OperationError('integrationTargetUnavailable')
    const outer = record(result.data), data = record(outer.response_data ?? outer)
    if (data.archived === true || data.in_trash === true || data.status === 'cancelled') throw new OperationError('integrationTargetUnavailable')
    if (calendar) return calendarSnapshot(data, payload.event_id, payload.send_updates)
    if (typeof data.id !== 'string' || data.id.replaceAll('-', '') !== String(payload.page_id).replaceAll('-', '')) throw new OperationError('integrationTargetUnavailable')
    return { targetId: payload.page_id }
  }

  return {
    name: `composio-${toolkit}`,
    async prepare(ownerId, payload) {
      const client = configured()
      const accountId = await account(client, ownerId)
      // Slack also uses the write tool's own annotations for destructive judgment.
      const tool = await client.tools.getRawComposioToolBySlug(write)
      const version = action === 'send_slack_message' ? SLACK_DELIVERY_CONTRACT : pinnedVersion(tool.version)
      return { accountId, version, context: await inspect(client, ownerId, accountId, payload), tool: write, annotations: tool.tags ?? [] }
    },
    async execute(input) {
      const { signal, ownerId, accountId, payload, approvalContext } = input
      signal.throwIfAborted()
      const client = configured()
      async function authorize() {
        signal.throwIfAborted()
        await input.beforeSend()
        signal.throwIfAborted()
      }
      async function beforeSend() {
        await authorize()
        if (await account(client, ownerId) !== accountId) throw new OperationError('integrationAccountUnavailable')
        signal.throwIfAborted()
        const current = await inspect(client, ownerId, accountId, payload)
        if (snapshotDigest(current) !== snapshotDigest(approvalContext)) throw new OperationError('operationTargetChanged')
        await authorize()
      }

      if (action === 'send_slack_message') return composioSlackDelivery(client).send({ ...input, beforeSend })
      if (action === 'cancel_calendar_event') {
        const eventId = String(payload.event_id)
        await deleteCalendarEvent(client, {
          ownerId, accountId, eventId, ifMatch: String(approvalContext?.etag ?? ''),
          sendUpdates: payload.send_updates as 'none' | 'all' | 'externalOnly', signal, beforeSend,
        })
        return { providerObjectId: eventId, evidenceDigest: createHash('sha256').update(JSON.stringify([accountId, action, approvalContext])).digest('hex') }
      }

      // Notion runs SDK preprocessing before its final beforeExecute hook.
      await beforeSend()
      const result = await client.tools.execute(write, {
        userId: ownerId, connectedAccountId: accountId, version: input.version,
        arguments: { block_id: payload.page_id, children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: payload.text } }] } }] },
      }, { signal, beforeExecute: async ({ params }) => { await beforeSend(); return params } })
      if (!result.successful) throw new OperationError('operationUncertain')
      const outer = record(result.data), data = record(outer.response_data ?? outer)
      if (data.ok === false || data.success === false || !Array.isArray(data.results) || data.results.length !== 1) throw new OperationError('operationUncertain')
      const id = record(data.results[0]).id
      if (typeof id !== 'string' || !id || id.length > 1024) throw new OperationError('operationUncertain')
      return { providerObjectId: id, evidenceDigest: createHash('sha256').update(JSON.stringify([accountId, action, payload, id])).digest('hex') }
    },
    async lookup(input) {
      if (action !== 'send_slack_message' || input.version !== SLACK_DELIVERY_CONTRACT || !connection) return null
      await account(connection, input.ownerId, input.accountId)
      input.signal?.throwIfAborted()
      return composioSlackDelivery(connection).lookup(input)
    },
  }
}
