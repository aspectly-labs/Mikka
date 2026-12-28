import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

let replays: string[] = []
let fail = false
let replayed = true
const secret = 'synthetic-isolated-cron-secret'
const eventId = '00000000-0000-4000-8000-000000000176'
mock.module(new URL('../../../../lib/coordinator/wake.ts', import.meta.url).href, { namedExports: {
  replayCoordinatorWake: async (id: string, signal: AbortSignal) => { assert.ok(signal instanceof AbortSignal); replays.push(id); if (fail) throw new Error('private-error-secret'); return replayed && !signal.aborted },
} })
let POST: typeof import('./route')['POST']
before(async () => { ({ POST } = await import('./route')) })
beforeEach(() => { process.env.CRON_SECRET = secret; replays = []; fail = false; replayed = true })
const call = (token: string | null = secret, body?: unknown) => POST(new Request('http://127.0.0.1/mikka/api/cron/coordinator-wakes', {
  method: 'POST',
  headers: token ? { authorization: `Bearer ${token}` } : {},
  body: JSON.stringify(body),
}))

test('cron requires the exact configured bearer before replaying an event', async () => {
  for (const token of [null, 'wrong-secret']) assert.equal((await call(token, { eventId })).status, 401)
  delete process.env.CRON_SECRET
  assert.equal((await call(secret, { eventId })).status, 503)
  process.env.CRON_SECRET = secret
  assert.deepEqual(replays, [])
})

test('explicit replay accepts only an event UUID and leaves other events alone', async () => {
  for (const body of [null, {}, { eventId: 'invalid' }, { eventId, userId: 'someone-else' }]) {
    assert.equal((await call(secret, body)).status, 400)
  }
  assert.deepEqual(replays, [])
  const result = await call(secret, { eventId })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await result.json(), { replayed: true })
  assert.deepEqual(replays, [eventId])
})
test('a deferred replay reports false without changing the response shape', async () => {
  replayed = false
  const result = await call(secret, { eventId })
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { replayed: false })
  fail = true
  const failed = await call(secret, { eventId })
  assert.equal(failed.status, 502)
  assert.doesNotMatch(await failed.text(), /private-error-secret/)
})
