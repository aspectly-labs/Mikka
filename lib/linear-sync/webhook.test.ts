import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { verifyLinearWebhook } from './webhook'

const secret = 'test-webhook-secret'
const event = {
  action: 'update',
  type: 'Issue',
  organizationId: 'org-test',
  webhookTimestamp: Date.now(),
  data: { id: 'issue-test' },
}

function request(payload: unknown, options: { signature?: string; body?: string; eventType?: string } = {}) {
  const body = options.body ?? JSON.stringify(payload)
  const signature = options.signature ?? createHmac('sha256', secret).update(body).digest('hex')
  return new Request('https://sync.example.test/mikka/api/webhooks/linear', {
    method: 'POST',
    headers: {
      'linear-delivery': 'delivery-test',
      'linear-event': options.eventType ?? 'Issue',
      'linear-signature': signature,
    },
    body,
  })
}

test('accepts a signed Linear event and returns the validated payload', async () => {
  const result = await verifyLinearWebhook(request(event), secret)
  assert.deepEqual(result, {
    ok: true,
    payload: { deliveryId: 'delivery-test', event },
  })
})

test('rejects invalid signatures, stale events, and oversized bodies', async () => {
  const invalid = await verifyLinearWebhook(request(event, { signature: '0'.repeat(64) }), secret)
  assert.ok(invalid instanceof Response)
  assert.equal(invalid.status, 401)
  assert.deepEqual(await invalid.json(), { error: 'Invalid Linear webhook signature' })

  const stale = await verifyLinearWebhook(request({ ...event, webhookTimestamp: Date.now() - 61_000 }), secret)
  assert.ok(stale instanceof Response)
  assert.equal(stale.status, 401)
  assert.deepEqual(await stale.json(), { error: 'Invalid or expired Linear webhook' })

  const oversized = await verifyLinearWebhook(new Request('https://sync.example.test', {
    method: 'POST',
    headers: {
      'content-length': '1000001',
      'linear-delivery': 'delivery-test',
      'linear-event': 'Issue',
      'linear-signature': '0'.repeat(64),
    },
    body: '',
  }), secret)
  assert.ok(oversized instanceof Response)
  assert.equal(oversized.status, 413)
  assert.deepEqual(await oversized.json(), { error: 'Webhook payload is too large' })
})
