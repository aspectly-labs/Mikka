import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import type { ComposioTriggerTypeView } from '@/lib/composio-triggers'

const originalWebhookSecret = process.env.COMPOSIO_WEBHOOK_SECRET
let composioClient: object | null = {}
let activeAccounts: { id: string; toolkit: string; isDefault: boolean }[] = []
let triggerTypesResult: ComposioTriggerTypeView[] | Error = []
const listTypeCalls: string[][] = []

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../../../../../lib/api-auth.ts', { getApiSession: async () => ({ user: { id: 'user-1' } }) })
stub('../../../../../lib/composio.ts', { getComposio: () => composioClient })
stub('../../../../../lib/composio-triggers.ts', {
  listActiveComposioAccounts: async () => activeAccounts,
  listComposioTriggerTypes: async (_client: unknown, toolkits: readonly string[]) => {
    listTypeCalls.push([...toolkits])
    if (triggerTypesResult instanceof Error) throw triggerTypesResult
    return triggerTypesResult
  },
})

let GET: typeof import('./route').GET
before(async () => { ({ GET } = await import('./route')) })
after(() => {
  if (originalWebhookSecret === undefined) delete process.env.COMPOSIO_WEBHOOK_SECRET
  else process.env.COMPOSIO_WEBHOOK_SECRET = originalWebhookSecret
})
beforeEach(() => {
  process.env.COMPOSIO_WEBHOOK_SECRET = 'whsec_test'
  composioClient = {}
  activeAccounts = [{ id: 'ca_1', toolkit: 'gmail', isDefault: true }]
  triggerTypesResult = [{
    slug: 'GMAIL_NEW_GMAIL_MESSAGE',
    name: 'New Gmail Message',
    description: 'Fires on incoming email.',
    toolkit: { slug: 'gmail', name: 'Gmail', logo: 'https://cdn.example/gmail.svg' },
    config: { type: 'object', properties: {}, required: [] },
    requiresConfig: false,
  }]
  listTypeCalls.length = 0
})

const get = (query = '') =>
  GET(new Request(`https://example.test/api/integrations/composio/triggers${query}`, {
    method: 'GET',
    headers: { cookie: 'session=synthetic' },
  }))

test('returns configured:false when Composio is unconfigured', async () => {
  composioClient = null
  const response = await get()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { configured: false, webhookConfigured: false, triggers: [] })
  assert.equal(listTypeCalls.length, 0)
})

test('defaults to the signed-in user active connected accounts toolkits when query is omitted', async () => {
  const response = await get()
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.configured, true)
  assert.equal(body.webhookConfigured, true)
  assert.equal(body.triggers.length, 1)
  assert.equal(body.triggers[0].slug, 'GMAIL_NEW_GMAIL_MESSAGE')
  assert.deepEqual(listTypeCalls, [['gmail']])

  listTypeCalls.length = 0
  activeAccounts = []
  const empty = await get()
  assert.equal(empty.status, 200)
  assert.deepEqual(await empty.json(), { configured: true, webhookConfigured: true, triggers: [] })
  assert.equal(listTypeCalls.length, 0)
})

test('accepts validated ?toolkits query and rejects invalid, own-integration, or >20 toolkits with 400', async () => {
  delete process.env.COMPOSIO_WEBHOOK_SECRET
  const ok = await get('?toolkits=gmail,notion,gmail')
  assert.equal(ok.status, 200)
  const body = await ok.json()
  assert.equal(body.webhookConfigured, false)
  assert.deepEqual(listTypeCalls, [['gmail', 'notion']])

  for (const bad of ['?toolkits=github', '?toolkits=Bad-Slug', `?toolkits=${Array.from({ length: 21 }, (_, i) => `app_${i}`).join(',')}`]) {
    const refused = await get(bad)
    assert.equal(refused.status, 400)
  }
})

test('returns 503 with Stripe error contract when Composio upstream is unreachable', async () => {
  triggerTypesResult = new Error('timeout')
  const response = await get('?toolkits=gmail')
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error?.code, 'UPSTREAM_UNAVAILABLE')
})
