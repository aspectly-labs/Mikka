import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'

type Verified = {
  version: 'V1' | 'V2' | 'V3'
  payload: Record<string, unknown>
  rawPayload: Record<string, unknown>
}

const originalApiKey = process.env.COMPOSIO_API_KEY
const originalWebhookSecret = process.env.COMPOSIO_WEBHOOK_SECRET

let verifyResult: Verified | Error = {
  version: 'V3',
  payload: {
    id: 'trg_1',
    uuid: 'trg_1',
    triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE',
    toolkitSlug: 'GMAIL',
    userId: 'user-1',
    payload: { messageId: 'm1', subject: 'Hello', sender: 'a@example.com' },
    metadata: { id: 'trg_1', toolkitSlug: 'GMAIL', triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE', connectedAccount: { id: 'ca_1' } },
  },
  rawPayload: { id: 'evt_raw_v3' },
}

const calls: string[] = []
const fireCalls: { deliveryId: string; payload: Record<string, unknown> }[] = []
let fireError: Error | null = null
const ingested: unknown[] = []
const pendingJobs: (() => Promise<void>)[] = []

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../../../../lib/composio-webhook.ts', {
  verifyComposioWebhook: async () => {
    if (verifyResult instanceof Error) throw verifyResult
    return verifyResult
  },
})
stub('../../../../lib/schedules/runtime.ts', {
  fireComposioAutomations: async (deliveryId: string, payload: Record<string, unknown>) => {
    calls.push('fireAutomations')
    fireCalls.push({ deliveryId, payload })
    if (fireError) throw fireError
    return 1
  },
})
stub('../../../../lib/background.ts', {
  afterJob: (_name: string, fn: () => Promise<void>) => {
    calls.push('afterJob')
    pendingJobs.push(fn)
  },
})
stub('../../../../lib/suggestions/store.ts', {
  ingestNotifications: async (items: unknown[]) => {
    ingested.push(...items)
  },
})

let POST: typeof import('./route').POST
before(async () => { ({ POST } = await import('./route')) })
after(() => {
  if (originalApiKey === undefined) delete process.env.COMPOSIO_API_KEY
  else process.env.COMPOSIO_API_KEY = originalApiKey
  if (originalWebhookSecret === undefined) delete process.env.COMPOSIO_WEBHOOK_SECRET
  else process.env.COMPOSIO_WEBHOOK_SECRET = originalWebhookSecret
})
beforeEach(() => {
  process.env.COMPOSIO_API_KEY = 'test-composio-key'
  process.env.COMPOSIO_WEBHOOK_SECRET = 'test-composio-secret'
  calls.length = 0
  fireCalls.length = 0
  ingested.length = 0
  pendingJobs.length = 0
  fireError = null
  verifyResult = {
    version: 'V3',
    payload: {
      id: 'trg_1',
      uuid: 'trg_1',
      triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE',
      toolkitSlug: 'GMAIL',
      userId: 'user-1',
      payload: { messageId: 'm1', subject: 'Hello', sender: 'a@example.com' },
      metadata: { id: 'trg_1', toolkitSlug: 'GMAIL', triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE', connectedAccount: { id: 'ca_1' } },
    },
    rawPayload: { id: 'evt_raw_v3' },
  }
})

const webhookRequest = (headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/webhooks/composio', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: '{}',
  })

test('awaits fireComposioAutomations with webhook-id header before 204 and keeps suggestion ingestion', async () => {
  const response = await POST(webhookRequest({ 'webhook-id': 'wh_msg_123' }))
  assert.equal(response.status, 204)
  assert.deepEqual(calls, ['fireAutomations', 'afterJob'])
  assert.equal(fireCalls.length, 1)
  assert.equal(fireCalls[0]!.deliveryId, 'wh_msg_123')
  assert.equal(fireCalls[0]!.payload.triggerSlug, 'GMAIL_NEW_GMAIL_MESSAGE')
  for (const job of pendingJobs) await job()
  assert.equal(ingested.length, 1)
})

test('falls back to rawPayload.id (V3) or rawPayload.log_id (V1/V2) when webhook-id header is absent', async () => {
  const v3Response = await POST(webhookRequest())
  assert.equal(v3Response.status, 204)
  assert.equal(fireCalls[0]!.deliveryId, 'evt_raw_v3')

  fireCalls.length = 0
  verifyResult = {
    version: 'V2',
    payload: verifyResult instanceof Error ? {} : verifyResult.payload,
    rawPayload: { log_id: 'log_v2_999' },
  }
  const v2Response = await POST(webhookRequest())
  assert.equal(v2Response.status, 204)
  assert.equal(fireCalls[0]!.deliveryId, 'log_v2_999')
})

test('returns 503 when fireComposioAutomations fails so Composio retries safely', async () => {
  fireError = new Error('db unavailable')
  const response = await POST(webhookRequest({ 'webhook-id': 'wh_retry_1' }))
  assert.equal(response.status, 503)
  assert.equal(pendingJobs.length, 0)
  assert.equal(ingested.length, 0)
})

test('returns 401 on signature verification failure and 503 when unconfigured', async () => {
  verifyResult = new Error('bad sig')
  assert.equal((await POST(webhookRequest({ 'webhook-id': 'wh_bad' }))).status, 401)
  assert.equal(fireCalls.length, 0)

  delete process.env.COMPOSIO_WEBHOOK_SECRET
  assert.equal((await POST(webhookRequest({ 'webhook-id': 'wh_unconf' }))).status, 503)
})
