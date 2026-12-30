import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, before, beforeEach, mock, test } from 'node:test'

// The schedule store is the database's (lib/schedules/dispatch.db.test.ts); here it records what the route hands it.
const fire = mock.fn(async (_payload: Record<string, unknown>): Promise<number> => 1)
mock.module(new URL('../schedules/runtime.ts', import.meta.url).href, { namedExports: { fireSlackAutomations: fire } })
let POST: typeof import('../../app/api/webhooks/slack/automations/route')['POST']
before(async () => { ({ POST } = await import('../../app/api/webhooks/slack/automations/route')) })
const fixtureEnv = { SLACK_SIGNING_SECRET: 'unit-only-signing-secret', SLACK_APP_ID: 'A1' }
const previousEnv = { SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET, SLACK_APP_ID: process.env.SLACK_APP_ID }
beforeEach(() => {
  Object.assign(process.env, fixtureEnv)
  fire.mock.resetCalls()
})
afterEach(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
const request = (payload: unknown, secret = fixtureEnv.SLACK_SIGNING_SECRET) => {
  const body = JSON.stringify(payload), timestamp = String(Math.floor(Date.now() / 1000))
  return new Request('http://localhost/api/webhooks/slack/automations', { method: 'POST', body, headers: {
    'x-slack-request-timestamp': timestamp, 'x-slack-signature': 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex') } })
}
const event = { type: 'event_callback', api_app_id: 'A1', team_id: 'T1', event_id: 'Ev1', event: { type: 'message', channel: 'C1', user: 'U1', ts: '1.1' } }

test('a forwarded event signed by Slack for this app reaches the automations', async () => {
  const response = await POST(request(event))
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual([response.status, await response.json()], [200, { queued: 1 }])
  assert.deepEqual(fire.mock.calls[0]!.arguments[0], event)
})

test('a bad signature is 401, another app’s event queues nothing, and no configuration is 503', async () => {
  assert.equal((await POST(request(event, 'another-secret'))).status, 401)
  const other = await POST(request({ ...event, api_app_id: 'A2' }))
  assert.deepEqual([other.status, await other.json()], [200, { queued: 0 }])
  delete process.env.SLACK_SIGNING_SECRET
  delete process.env.SLACK_APP_ID
  assert.equal((await POST(request(event))).status, 503)
  assert.equal(fire.mock.callCount(), 0)
})

test('a store failure is 503', async () => {
  fire.mock.mockImplementationOnce(async () => { throw new Error('database unavailable') })
  assert.equal((await POST(request(event))).status, 503)
})
