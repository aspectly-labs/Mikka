import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

// The count on 收件箱 reads `count=1` on every page: it must write and wake nothing, and count what the list shows.
const effects: string[] = []
const items = [{ id: 'a', source: 'gmail' }, { id: 'b', source: 'gmail' }, { id: 'c', source: 'github' }]
const lib = (path: string) => new URL(`../../../lib/${path}`, import.meta.url).href
mock.module(lib('api-auth.ts'), { namedExports: { auth: { api: { getSession: async () => ({ user: { id: 'owner' } }) } }, getApiSession: async () => ({ user: { id: 'owner' } }) } })
mock.module(lib('background.ts'), { namedExports: { afterJob: (name: string) => { effects.push(name) } } })
mock.module(lib('db/index.ts'), { namedExports: { pool: { query: async () => ({ rows: [{ suggestionId: 'b', status: 'running', runId: null, subagentId: null }] }) } } })
mock.module(lib('suggestions/action-title.ts'), { namedExports: { ACTION_LOCALES: ['en', 'zh-CN'] } })
mock.module(lib('suggestions/action-title-server.ts'), { namedExports: { rememberLocale: async () => { effects.push('rememberLocale') } } })
mock.module(lib('suggestions/sources.ts'), { namedExports: { ensureComposioTriggers: async () => { effects.push('ensureComposioTriggers') } } })
mock.module(lib('coordinator/wake.ts'), { namedExports: { wakeCoordinator: async () => { effects.push('wakeCoordinator') } } })
mock.module(lib('suggestions/store.ts'), { namedExports: {
  listSuggestions: async () => items,
  recordTimeZone: async () => { effects.push('recordTimeZone') },
  todaysBriefing: async (_user: string, zone: string) => { effects.push('briefing:' + zone) },
} })
mock.module(lib('suggestions/time-zone.ts'), { namedExports: { readTimeZoneSetting: async () => ({ timeZone: 'Europe/Paris' }) } })
let GET: typeof import('./route')['GET']
let POST: typeof import('./route')['POST']
before(async () => { ({ GET, POST } = await import('./route')) })
beforeEach(() => { effects.length = 0 })

test('count=1 counts the cards the list shows and has no side effect', async () => {
  const response = await GET(new Request('https://mikka.example/api/suggestions?count=1&tz=Asia%2FShanghai&locale=en'))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { count: 2 })
  assert.deepEqual(effects, [])
})

test('list reads show the counted cards without scheduling work or waking a bot', async () => {
  const response = await GET(new Request('https://mikka.example/api/suggestions?tz=Asia%2FShanghai&locale=en'))
  const body = await response.json() as { groups: { items: { id: string }[] }[] }
  assert.equal(body.groups.flatMap(group => group.items).length, 2)
  assert.deepEqual(effects, [])
})

test('only an explicit same-origin refresh schedules preferences, trigger repair and briefing delivery', async () => {
  const refresh = (origin: string) => POST(new Request('https://mikka.example/api/suggestions?tz=Asia%2FShanghai&locale=en', {
    method: 'POST', headers: { origin },
  }))
  assert.equal((await refresh('https://other.example')).status, 403)
  assert.deepEqual(effects, [])
  assert.equal((await refresh('https://mikka.example')).status, 204)
  assert.deepEqual(effects, ['after:composio-triggers', 'recordTimeZone', 'after:remember-locale', 'briefing:Europe/Paris'])
})

test('a refresh without a new detection uses the saved zone', async () => {
  const response = await POST(new Request('https://mikka.example/api/suggestions', {
    method: 'POST', headers: { origin: 'https://mikka.example' },
  }))
  assert.equal(response.status, 204)
  assert.deepEqual(effects, ['after:composio-triggers', 'briefing:Europe/Paris'])
})
