import assert from 'node:assert/strict'
import test, { before, beforeEach, mock } from 'node:test'
import { hashUserId } from '../lib/request-log'

// Real GET handler and request-log wrapper; only auth and the history reader
// are replaced. No database, network, model or credentials used.
let user: string | null = null
let historyError: Error | null = null
const histories: unknown[][] = []
const logs: string[] = []
const history = { sessions: [], sessionId: null, turns: [] }
class StoreError extends Error { constructor(message: string, public status: number) { super(message) } }
let historyGET: typeof import('../app/api/agent/sessions/route').GET

before(async () => {
  mock.module(new URL('../lib/auth.ts', import.meta.url).href, { namedExports: { auth: { api: { getSession: async () => user ? { user: { id: user }, session: { id: 'legacy-fixture-session' } } : null } } } })
  mock.module(new URL('../lib/agent-store.ts', import.meta.url).href, { namedExports: {
    AgentStoreError: StoreError,
    getAgentHistory: async (...args: unknown[]) => {
      histories.push(args)
      if (historyError) throw historyError
      return history
    },
  } })
  for (const method of ['log', 'warn', 'error'] as const) mock.method(console, method, (line: string) => { logs.push(line) })
  historyGET = (await import('../app/api/agent/sessions/route')).GET
})

beforeEach(() => {
  user = null; historyError = null
  histories.length = 0; logs.length = 0
})

function logged(response: Response, route: string) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const entry = JSON.parse(logs.at(-1)!)
  assert.equal(entry.route, route)
  assert.equal(entry.method, 'GET')
  assert.equal(entry.status, response.status)
  assert.equal(entry.userIdHash, user ? hashUserId(user) : null)
  assert.doesNotMatch(logs.at(-1)!, /private-|raw-user|cookie-secret/)
}

test('retained GET route rejects anonymous reads without reaching the reader', async () => {
  const response = await historyGET(new Request('https://mikka.test/api/agent/sessions?token=private-token', { headers: { cookie: 'cookie-secret' } }))
  assert.equal(response.status, 401)
  logged(response, '/api/agent/sessions')
  assert.deepEqual(histories, [])
})

test('history GET passes only the authenticated owner, validated saved ID and read mode to the reader', async () => {
  user = 'raw-user'
  const id = '11111111-1111-4111-8111-111111111111'
  const response = await historyGET(new Request(`https://mikka.test/api/agent/sessions?sessionId=${id}&userId=other`))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), history)
  assert.deepEqual(histories, [[user, id, false]])
  logged(response, '/api/agent/sessions')
  await historyGET(new Request('https://mikka.test/api/agent/sessions?new=1'))
  assert.deepEqual(histories[1], [user, undefined, true])
})

test('invalid history IDs stop before the reader; reader not-found and failures retain 404/503', async () => {
  user = 'raw-user'
  const invalid = await historyGET(new Request('https://mikka.test/api/agent/sessions?sessionId=private-invalid'))
  assert.equal(invalid.status, 400)
  assert.deepEqual(histories, [])
  logged(invalid, '/api/agent/sessions')
  historyError = new StoreError('not found', 404)
  const missing = await historyGET(new Request('https://mikka.test/api/agent/sessions'))
  assert.equal(missing.status, 404)
  logged(missing, '/api/agent/sessions')
  historyError = new Error('private database detail')
  const unavailable = await historyGET(new Request('https://mikka.test/api/agent/sessions'))
  assert.equal(unavailable.status, 503)
  assert.doesNotMatch(await unavailable.text(), /private database detail/)
  logged(unavailable, '/api/agent/sessions')
})
