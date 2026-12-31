import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ensureComposioTriggers,
  listActiveComposioAccounts,
  listComposioTriggerTypes,
  type ComposioAccountsClient,
  type ComposioTriggersClient,
} from './composio-triggers'
import { ScheduleError, type ComposioEventTrigger } from './schedules/contract'

test('listActiveComposioAccounts filters disabled, inactive, needsReconnect, and own-integration accounts', async () => {
  const client: ComposioAccountsClient = {
    connectedAccounts: {
      list: async ({ cursor }) => cursor ? { items: [], nextCursor: null } : {
        items: [
          { id: 'ca_gmail_1', status: 'ACTIVE', isDisabled: false, createdAt: '2026-01-01T00:00:00Z', toolkit: { slug: 'gmail' } },
          { id: 'ca_gmail_2', status: 'ACTIVE', isDisabled: true, createdAt: '2026-01-02T00:00:00Z', toolkit: { slug: 'gmail' } },
          { id: 'ca_notion_1', status: 'ACTIVE', isDisabled: false, createdAt: '2026-01-03T00:00:00Z', toolkit: { slug: 'notion' } },
          { id: 'ca_slack_expired', status: 'EXPIRED', isDisabled: false, createdAt: '2026-01-04T00:00:00Z', toolkit: { slug: 'slack' } },
          { id: 'ca_github_own', status: 'ACTIVE', isDisabled: false, createdAt: '2026-01-05T00:00:00Z', toolkit: { slug: 'github' } },
        ],
        nextCursor: null,
      },
    },
  }
  const accounts = await listActiveComposioAccounts(client, 'user-1', async () => [
    { accountId: 'ca_notion_1', toolkit: 'notion', email: null, emailChecked: true, lastAttemptAt: null, isDefault: true, needsReconnect: true },
  ])
  assert.deepEqual(accounts, [{ id: 'ca_gmail_1', toolkit: 'gmail', isDefault: true }])
})

test('listComposioTriggerTypes paginates, sets requiresConfig, caches per toolkit, and evicts failures', async () => {
  const calls: { toolkits: string[]; cursor?: string }[] = []
  let failNext = false
  const client: Pick<ComposioTriggersClient, 'triggers'> = {
    triggers: {
      listActive: async () => ({ items: [], nextCursor: null }),
      create: async () => ({ triggerId: 't_1' }),
      listTypes: async query => {
        calls.push({ toolkits: query.toolkits, cursor: query.cursor })
        if (failNext) throw new Error('upstream down')
        if (query.toolkits.includes('gmail') && !query.cursor) {
          return {
            items: [{
              slug: 'GMAIL_NEW_GMAIL_MESSAGE',
              name: 'New Gmail Message',
              description: 'Fires when a new message arrives.',
              toolkit: { slug: 'GMAIL', name: 'Gmail', logo: 'https://cdn.example/gmail.svg' },
              config: { type: 'object', properties: { labelIds: { type: 'string' } }, required: [] },
            }],
            nextCursor: 'page-2',
          }
        }
        if (query.cursor === 'page-2') {
          return {
            items: [{
              slug: 'NOTION_PAGE_UPDATED',
              name: 'Notion Page Updated',
              description: 'Fires when a Notion page changes.',
              toolkit: { slug: 'notion', name: 'Notion', logo: 'https://cdn.example/notion.svg' },
              config: { type: 'object', properties: { page_id: { type: 'string' } }, required: ['page_id'] },
            }],
            nextCursor: null,
          }
        }
        return {
          items: [{
            slug: 'HUBSPOT_CONTACT_CREATED',
            name: 'Contact Created',
            description: 'Fires on new HubSpot contact.',
            toolkit: { slug: 'hubspot', name: 'HubSpot', logo: '' },
            config: {},
          }],
          nextCursor: null,
        }
      },
    },
  }

  const now = 1_000_000
  const first = await listComposioTriggerTypes(client, ['gmail', 'notion'], now)
  assert.deepEqual(first.map(item => [item.slug, item.toolkit.slug, item.requiresConfig]), [
    ['GMAIL_NEW_GMAIL_MESSAGE', 'gmail', false],
    ['NOTION_PAGE_UPDATED', 'notion', true],
  ])
  assert.equal(calls.length, 2)

  // Cached hit makes zero extra calls; requesting cached + uncached only fetches the uncached slug.
  const second = await listComposioTriggerTypes(client, ['gmail', 'hubspot'], now + 1000)
  assert.deepEqual(second.map(item => item.slug), ['GMAIL_NEW_GMAIL_MESSAGE', 'HUBSPOT_CONTACT_CREATED'])
  assert.deepEqual(calls.slice(2), [{ toolkits: ['hubspot'], cursor: undefined }])

  // Failed fetch is evicted from cache so the next call retries.
  failNext = true
  await assert.rejects(listComposioTriggerTypes(client, ['airtable'], now + 2000), /upstream down/)
  failNext = false
  const recovered = await listComposioTriggerTypes(client, ['airtable'], now + 3000)
  assert.deepEqual(recovered, [])
})

test('ensureComposioTriggers reuses matching active instances, creates missing/changed configs, and maps errors', async () => {
  const created: { userId: string; slug: string; body: { connectedAccountId?: string; triggerConfig?: Record<string, unknown> } }[] = []
  let createError: unknown = null
  const activeItems = [
    { connectedAccountId: 'ca_gmail_1', disabledAt: null, triggerName: 'GMAIL_NEW_GMAIL_MESSAGE', triggerConfig: { labelIds: 'INBOX' } },
    { connectedAccountId: 'ca_notion_1', disabledAt: '2026-01-01T00:00:00Z', triggerName: 'NOTION_PAGE_UPDATED', triggerConfig: {} },
  ]
  const client: Pick<ComposioTriggersClient, 'triggers'> = {
    triggers: {
      listActive: async () => ({ items: activeItems, nextCursor: null }),
      create: async (userId, slug, body) => {
        if (createError) throw createError
        created.push({ userId, slug, body })
        return { triggerId: `trg_${created.length}` }
      },
      listTypes: async () => ({ items: [], nextCursor: null }),
    },
  }
  const accounts = [
    { id: 'ca_gmail_1', toolkit: 'gmail', isDefault: true },
    { id: 'ca_notion_1', toolkit: 'notion', isDefault: true },
  ]
  const triggers: ComposioEventTrigger[] = [
    // Already active with identical config -> should NOT call create.
    { source: 'composio', toolkit: 'gmail', trigger: 'GMAIL_NEW_GMAIL_MESSAGE', config: { labelIds: 'INBOX' } },
    // Same trigger with different config -> SHOULD create once even if listed twice.
    { source: 'composio', toolkit: 'gmail', trigger: 'GMAIL_NEW_GMAIL_MESSAGE', config: { labelIds: 'STARRED' } },
    { source: 'composio', toolkit: 'gmail', trigger: 'GMAIL_NEW_GMAIL_MESSAGE', config: { labelIds: 'STARRED' } },
    // Existing instance is disabled -> SHOULD create active one.
    { source: 'composio', toolkit: 'notion', trigger: 'NOTION_PAGE_UPDATED' },
  ]

  await ensureComposioTriggers(client, 'user-1', triggers, accounts)
  assert.deepEqual(created, [
    { userId: 'user-1', slug: 'GMAIL_NEW_GMAIL_MESSAGE', body: { connectedAccountId: 'ca_gmail_1', triggerConfig: { labelIds: 'STARRED' } } },
    { userId: 'user-1', slug: 'NOTION_PAGE_UPDATED', body: { connectedAccountId: 'ca_notion_1' } },
  ])

  // Not-found trigger type maps to 403 scheduleComposioUnavailable.
  createError = Object.assign(new Error('not found'), { name: 'ComposioTriggerTypeNotFoundError', status: 404 })
  await assert.rejects(
    ensureComposioTriggers(client, 'user-1', [{ source: 'composio', toolkit: 'gmail', trigger: 'GMAIL_UNKNOWN_TRIGGER' }], accounts),
    (error: unknown) => error instanceof ScheduleError && error.code === 'scheduleComposioUnavailable' && error.status === 403,
  )

  // Transient 5xx maps to 503 scheduleComposioUnreachable.
  createError = Object.assign(new Error('502 bad gateway'), { status: 502 })
  await assert.rejects(
    ensureComposioTriggers(client, 'user-1', [{ source: 'composio', toolkit: 'gmail', trigger: 'GMAIL_OTHER_TRIGGER' }], accounts),
    (error: unknown) => error instanceof ScheduleError && error.code === 'scheduleComposioUnreachable' && error.status === 503,
  )
})
