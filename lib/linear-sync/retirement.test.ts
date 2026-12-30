import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mock, test } from 'node:test'

const automationDeliveries: string[] = []
let revocations = 0
let failRevocation = false
let failQueue = false
mock.module('@/lib/schedules/runtime', { namedExports: {
  fireLinearAutomations: async (id: string) => {
    if (failQueue) throw new Error('queue unavailable')
    automationDeliveries.push(id)
    return 2
  },
} })
mock.module('./oauth-revocation', { namedExports: {
  processLinearOAuthRevocation: async () => {
    revocations++
    if (failRevocation) throw new Error('fixture failure')
  },
} })

test('signed webhooks still deliver automations and revocations', async () => {
  const webhook = await import('../../app/api/webhooks/linear/route')
  const forwarded = await import('../../app/api/webhooks/linear/automations/route')
  process.env.LINEAR_WEBHOOK_SECRET = 'test-webhook'
  const makeRequest = (payload: Record<string, unknown>, eventType: string, signatureOverride?: string, suffix = '') => {
    const body = JSON.stringify(payload)
    const signature = signatureOverride ?? createHmac('sha256', 'test-webhook').update(body).digest('hex')
    return new Request('https://app.invalid/mikka/api/webhooks/linear' + suffix, {
      method: 'POST', headers: { 'linear-event': eventType, 'linear-delivery': 'delivery', 'linear-signature': signature }, body,
    })
  }
  const ordinary = { action: 'update', type: 'Issue', organizationId: 'org', webhookTimestamp: Date.now(), data: { id: 'issue' } }
  assert.equal((await webhook.POST(makeRequest(ordinary, 'Issue', '0'.repeat(64)))).status, 401)
  assert.equal((await forwarded.POST(makeRequest(ordinary, 'Issue', '0'.repeat(64), '/automations'))).status, 401)
  assert.deepEqual(automationDeliveries, [], 'an unsigned delivery reaches no automation')
  const response = await webhook.POST(makeRequest(ordinary, 'Issue'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { disabled: true })
  assert.deepEqual(automationDeliveries, ['delivery'], 'a signed delivery reaches automations with sync off')
  assert.equal(revocations, 0)

  const revoked = { action: 'remove', type: 'OAuthAuthorization', organizationId: 'org', webhookTimestamp: Date.now(), data: { userId: 'linear-user' } }
  const forward = (payload: Record<string, unknown> & { type: string }) => forwarded.POST(makeRequest(payload, payload.type, undefined, '/automations'))
  const forwardedRevocation = await forward(revoked)
  assert.equal(forwardedRevocation.status, 200)
  assert.deepEqual(await forwardedRevocation.json(), { queued: 2 })
  assert.deepEqual(automationDeliveries, ['delivery', 'delivery'])
  assert.equal(revocations, 0, 'the forwarding endpoint never revokes credentials')

  const ignored = { ...ordinary, type: 'Project' }
  assert.equal(await (await webhook.POST(makeRequest(ignored, ignored.type))).text(), '')
  assert.deepEqual(await (await forward(ignored)).json(), { queued: 0 })
  assert.equal(automationDeliveries.length, 2, 'ignored deliveries do not reach scheduling')

  failQueue = true
  for (const response of [await webhook.POST(makeRequest(revoked, revoked.type)), await forward(revoked)]) {
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'Could not queue automations' })
  }
  assert.equal(revocations, 0, 'direct delivery must queue before revoking')
  failQueue = false
  const revokeResponse = await webhook.POST(makeRequest(revoked, 'OAuthAuthorization'))
  assert.equal(revokeResponse.status, 200)
  assert.equal(revocations, 1)

  failRevocation = true
  try {
    const retry = await webhook.POST(makeRequest(revoked, 'OAuthAuthorization'))
    assert.equal(retry.status, 503)
    assert.equal(retry.headers.get('retry-after'), '60')
    assert.deepEqual(await retry.json(), { error: 'Could not process revocation' })
  } finally { failRevocation = false }
})
