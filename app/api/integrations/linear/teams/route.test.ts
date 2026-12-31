import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

let connectionRows: { userId: string }[] = []
let tokenResult: string | Error = 'lin_token_1'
let teamsResult: { id: string; key: string; name: string; states: { id: string; name: string; type: string }[] }[] | Error = []

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../../../../../lib/api-auth.ts', { getApiSession: async () => ({ user: { id: 'user-1' } }) })
stub('../../../../../lib/db/index.ts', {
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => connectionRows,
        }),
      }),
    }),
  },
})
stub('../../../../../lib/linear-sync/tokens.ts', {
  linearAccessToken: async () => {
    if (tokenResult instanceof Error) throw tokenResult
    return tokenResult
  },
})
stub('../../../../../lib/linear-sync/client.ts', {
  linearTeams: async () => {
    if (teamsResult instanceof Error) throw teamsResult
    return teamsResult
  },
})

let GET: typeof import('./route').GET
before(async () => { ({ GET } = await import('./route')) })
beforeEach(() => {
  connectionRows = []
  tokenResult = 'lin_token_1'
  teamsResult = []
})

const get = () =>
  GET(new Request('https://example.test/api/integrations/linear/teams', {
    method: 'GET',
    headers: { cookie: 'session=synthetic' },
  }))

test('returns connected:false when user has no active Linear connection', async () => {
  const response = await get()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { connected: false, teams: [] })
})

test('returns connected:true with id/key/name teams when Linear is connected', async () => {
  connectionRows = [{ userId: 'user-1' }]
  teamsResult = [
    { id: 'team-1', key: 'ENG', name: 'Engineering', states: [{ id: 's1', name: 'Todo', type: 'unstarted' }] },
    { id: 'team-2', key: 'OPS', name: 'Operations', states: [] },
  ]
  const response = await get()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    connected: true,
    teams: [
      { id: 'team-1', key: 'ENG', name: 'Engineering' },
      { id: 'team-2', key: 'OPS', name: 'Operations' },
    ],
  })
})

test('returns 503 with Stripe error contract when Linear upstream is unreachable', async () => {
  connectionRows = [{ userId: 'user-1' }]
  teamsResult = new Error('Linear GraphQL unreachable')
  const response = await get()
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error?.code, 'UPSTREAM_UNAVAILABLE')
})
