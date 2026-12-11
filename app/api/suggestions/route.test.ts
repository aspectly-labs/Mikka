import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

const effects: string[] = []
const listed: string[] = []
let authenticated = true
const items = [
  { id: 'a', source: 'gmail' }, { id: 'b', source: 'gmail' },
  { id: 'c', source: 'github' }, { id: 'd', source: 'github' },
]
const lib = (path: string) => new URL(`../../../lib/${path}`, import.meta.url).href
mock.module(lib('api-auth.ts'), { namedExports: {
  getApiSession: async () => authenticated ? { user: { id: 'owner' } } : null,
} })
mock.module(lib('background.ts'), { namedExports: { afterJob: (name: string) => { effects.push(name) } } })
mock.module(lib('db/index.ts'), { namedExports: { pool: { query: async (sql: string, [owner, ids]: [string, string[]]) => {
  assert.match(sql, /^SELECT /)
  assert.equal(owner, 'owner')
  assert.deepEqual(ids, items.map(item => item.id))
  return { rows: [
    { suggestionId: 'b', status: 'running', runId: 'run', subagentId: null },
    { suggestionId: 'd', status: 'finished', runId: null, subagentId: null },
  ] }
} } } })
mock.module(lib('suggestions/action-title-server.ts'), { namedExports: { rememberLocale: async () => { effects.push('rememberLocale') } } })
mock.module(lib('suggestions/sources.ts'), { namedExports: { ensureComposioTriggers: async () => { effects.push('ensureComposioTriggers') } } })
mock.module(lib('suggestions/store.ts'), { namedExports: {
  listSuggestions: async (userId: string) => { listed.push(userId); return items },
  recordTimeZone: async () => { effects.push('recordTimeZone') },
  todaysBriefing: async () => { effects.push('todaysBriefing') },
} })
mock.module(lib('suggestions/time-zone.ts'), { namedExports: { manualTimeZone: async () => null } })
let GET: typeof import('./route')['GET']
before(async () => { ({ GET } = await import('./route')) })
beforeEach(() => { effects.length = 0; listed.length = 0; authenticated = true })

const base = 'https://mikka.example/api/suggestions'
const url = base + '?tz=Asia%2FShanghai&locale=en'

test('full GET, prefetch, repeated reads and count expose only the existing cards, without scheduling or writing', async () => {
  for (const [target, headers] of [
    [base, {}], [url, { purpose: 'prefetch' }], [url, { 'sec-purpose': 'prefetch;prerender' }],
    [base, {}], [url, { 'sec-fetch-site': 'cross-site' }], [url, { origin: 'https://other.example' }],
  ] as [string, HeadersInit][]) {
    const response = await GET(new Request(target, { headers }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const body = await response.json()
    assert.deepEqual(body.groups.map((group: { source: string; items: { id: string }[] }) =>
      [group.source, group.items.map(item => item.id)]), [['gmail', ['a']], ['github', ['c']]])
    assert.deepEqual(body.inProgress.map((item: { id: string; state: string }) => [item.id, item.state]), [['b', 'running']])
    assert.deepEqual(effects, [])
  }
  const count = await GET(new Request(url + '&count=1'))
  assert.equal(count.status, 200)
  assert.deepEqual(await count.json(), { count: 2 })
  assert.deepEqual(effects, [])
  assert.deepEqual(listed, Array(7).fill('owner'))
})

test('legacy interactive clients can still report their own context, but cannot trigger a briefing or repair', async () => {
  for (const headers of [{}, { 'sec-fetch-site': 'same-origin' }] as HeadersInit[]) {
    effects.length = 0
    const response = await GET(new Request(url, { headers }))
    assert.equal(response.status, 200)
    assert.deepEqual(effects, ['after:record-time-zone', 'after:remember-locale'])
  }
})

test('a signed-out list or count request performs no read or maintenance', async () => {
  authenticated = false
  for (const suffix of ['', '&count=1']) assert.equal((await GET(new Request(url + suffix))).status, 401)
  assert.deepEqual(listed, [])
  assert.deepEqual(effects, [])
})
