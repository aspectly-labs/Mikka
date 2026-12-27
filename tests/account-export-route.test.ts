import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'

let user: { id: string } | null = { id: 'owner' }, valid = true, busy = false, lockResponse = false
const calls: Array<{ kind: string; owner?: string; options?: unknown }> = []
let authority: (() => Promise<void>) | undefined
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../lib/auth.ts', { auth: { api: { getSession: async (options: { headers: Headers }) => {
  calls.push({ kind: 'browser', options })
  return options.headers.get('cookie') === 'browser-fixture' && user ? { user, session: { id: "browser-session" } } : null
} } } })
stub('../lib/api-auth.ts', { auth: { api: { getSession: async () => { throw Error('Workspace API token identity cannot authorize a complete account export') } } } })
stub('../lib/account/export.ts', {
  claimExport: async (owner: string) => { calls.push({ kind: 'claim', owner }); return valid ? busy ? { status: 'busy' } : { status: 'claimed', transfer: { release() { calls.push({ kind: 'release', owner }) } } } : { status: 'invalid' } },
  isExportCurrent: async (owner: string) => { calls.push({ kind: 'check', owner }); return valid },
  streamAccountExport: (scope: { userId: string }, _now: Date, options: { assertCurrent: () => Promise<void> }) => {
    calls.push({ kind: 'stream', owner: scope.userId }); authority = options.assertCurrent
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"format":"mikka-account-export"}')); controller.close() } })
    if (lockResponse) stream.getReader()
    return stream
  },
})
let GET: typeof import('../app/api/account/export/[token]/route').GET
before(async () => { GET = (await import('../app/api/account/export/[token]/route')).GET })
function request(browser = true) { return new Request('https://app.example.invalid/mikka/api/account/export/fixture-token', { headers: browser ? { cookie: 'browser-fixture' } : { authorization: 'Bearer mkp_fixture' } }) }
const params = { params: Promise.resolve({ token: 'fixture-token' }) }
function reset() { user = { id: 'owner' }; valid = true; busy = false; lockResponse = false; authority = undefined; calls.length = 0 }

test('a workspace API token without a browser session cannot read account-wide data or files', async () => {
  reset()
  assert.equal((await GET(request(false), params)).status, 401)
  assert.deepEqual(calls.map(call => call.kind), ['browser'])
})
test('an expired or foreign export grant refuses before account metadata or object enumeration', async () => {
  reset(); valid = false
  assert.equal((await GET(request(), params)).status, 404)
  assert.deepEqual(calls.map(call => call.kind), ['browser', 'claim'])
})
test('only an authenticated owner of a live link receives a private busy response', async () => {
  reset(); busy = true
  const response = await GET(request(), params)
  assert.equal(response.status, 409)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(calls.map(call => call.kind), ['browser', 'claim'])
})
test('response construction failure releases the admitted download', async () => {
  reset(); lockResponse = true
  await assert.rejects(GET(request(), params), TypeError)
  assert.deepEqual(calls.map(call => call.kind), ['browser', 'claim', 'stream', 'release'])
})
test('the streamed response retains JSON/download privacy and rechecks live browser and grant authority', async () => {
  reset()
  const response = await GET(request(), params)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.match(response.headers.get('content-disposition')!, /mikka-export-\d{4}-\d{2}-\d{2}\.json/)
  assert.ok(authority)
  await authority()
  await authority()
  assert.deepEqual(calls.map(call => call.kind), ['browser', 'claim', 'stream', 'browser', 'check', 'browser', 'check'])
  const browserCalls = calls.filter(call => call.kind === 'browser')
  for (const call of browserCalls) assert.deepEqual((call.options as { query: unknown }).query, { disableCookieCache: true, disableRefresh: true })
  assert.ok(calls.filter(call => ['stream', 'claim', 'check'].includes(call.kind)).every(call => call.owner === 'owner'))
  valid = false
  await assert.rejects(authority(), /authorization expired/)
  valid = true; user = null
  const before = calls.filter(call => call.kind === 'check').length
  await assert.rejects(authority(), /authorization expired/)
  assert.equal(calls.filter(call => call.kind === 'check').length, before, 'revoked session cannot reach the grant check')
})
