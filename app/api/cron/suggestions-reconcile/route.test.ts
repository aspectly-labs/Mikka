import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import type { ReconcileResult } from '@/lib/suggestions/reconcile'

const originalSecret = process.env.CRON_SECRET
const secret = 'source-only-cron-test-secret'
const result = (): ReconcileResult => ({ people: 2, read: { gmail: 3 }, failed: {}, reconnect: {}, deferred: 1, linear: { deliveries: 4, notifications: 2 }, github: { configured: true, scanned: 30, failed: 27, redelivered: 25, errors: 0 } })
const reconcile = mock.fn(async (_options: { deadline: number }) => result())
mock.module(new URL('../../../../lib/suggestions/reconcile.ts', import.meta.url).href, { namedExports: { reconcileSuggestions: reconcile } })
const sweepResult = () => ({ enabled: true, scopes: 2, observed: 3, failed: 0, deferred: 0 })
const sweep = mock.fn(async (_options: { deadline: number }) => sweepResult())
mock.module(new URL('../../../../lib/factory/monitor-cron.ts', import.meta.url).href, { namedExports: { runFactoryMonitorCron: sweep } })
const relayResult = () => ({ enabled: true, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 })
const relay = mock.fn(async (_options: { deadline: number }) => relayResult())
mock.module(new URL('../../../../lib/github/official-relay-recovery.ts', import.meta.url).href, { namedExports: { reconcileOfficialGitHubRelays: relay } })
let GET: typeof import('./route')['GET']
before(async () => { ({ GET } = await import('./route')) })
beforeEach(() => {
  reconcile.mock.mockImplementation(async () => result())
  reconcile.mock.resetCalls()
  relay.mock.mockImplementation(async () => relayResult())
  relay.mock.resetCalls()
  sweep.mock.mockImplementation(async () => sweepResult())
  sweep.mock.resetCalls()
})
after(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET
  else process.env.CRON_SECRET = originalSecret
})

test('missing cron configuration returns 503 without accessing GitHub', async () => {
  delete process.env.CRON_SECRET
  const response = await GET(new Request('https://preview.example.test/mikka/api/cron/suggestions-reconcile'))
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(reconcile.mock.callCount(), 0)
  assert.equal(relay.mock.callCount(), 0, 'no relay access without the cron bearer')
  assert.equal(sweep.mock.callCount(), 0, 'no Factory read or write without the bearer')
})

test('an invalid bearer returns 401 without accessing GitHub', async () => {
  process.env.CRON_SECRET = secret
  const response = await GET(new Request('https://preview.example.test/mikka/api/cron/suggestions-reconcile', {
    headers: { authorization: 'Bearer incorrect-test-secret' },
  }))
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(reconcile.mock.callCount(), 0)
  assert.equal(relay.mock.callCount(), 0, 'no relay access without the cron bearer')
  assert.equal(sweep.mock.callCount(), 0, 'no Factory read or write without the bearer')
})

const request = () => new Request('https://preview.example.test/mikka/api/cron/suggestions-reconcile', { headers: { authorization: `Bearer ${secret}` } })

test('an authorized call preserves all nested counts and gives reconciliation a 40-second budget', async () => {
  process.env.CRON_SECRET = secret
  const started = Date.now()
  const response = await GET(request())
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { ...result(), factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
  assert.equal(reconcile.mock.callCount(), 1)
  const deadline = reconcile.mock.calls[0].arguments[0].deadline
  assert.ok(deadline >= started + 40_000 && deadline <= Date.now() + 40_000)
})

test('an unconfigured GitHub backfill reports 503 with the complete result', async () => {
  process.env.CRON_SECRET = secret
  const summary = result()
  summary.github!.configured = false
  reconcile.mock.mockImplementation(async () => summary)
  const response = await GET(request())
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ...summary, factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
})

test('GitHub errors and caught source failures report 502 with the complete result', async () => {
  process.env.CRON_SECRET = secret
  for (const source of ['github-response', 'github-thrown', 'linear', 'composio', 'gmail']) {
    const summary = result()
    if (source === 'github-response') summary.github!.errors = 1
    else if (source === 'github-thrown') { summary.github = null; summary.failed.github = 1 }
    else summary.failed[source] = 1
    reconcile.mock.mockImplementation(async () => summary)
    const response = await GET(request())
    assert.equal(response.status, 502, source)
    assert.deepEqual(await response.json(), { ...summary, factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
  }
})

test('a connection that needs reconnecting is reported, not a failed run', async () => {
  process.env.CRON_SECRET = secret
  const summary = result()
  summary.reconnect.notion = 1
  reconcile.mock.mockImplementation(async () => summary)
  const response = await GET(request())
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).reconnect, { notion: 1 })
})

test('the Factory monitor sweep runs once, alongside the backfill, with a 50-second budget', async () => {
  process.env.CRON_SECRET = secret
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  reconcile.mock.mockImplementation(async () => { order.push('suggestions:start'); await gate; return result() })
  sweep.mock.mockImplementation(async () => { order.push('factory'); release(); return sweepResult() })
  const started = Date.now()
  const response = await GET(request())
  assert.equal(response.status, 200)
  assert.deepEqual(order, ['suggestions:start', 'factory'], 'the sweep does not wait for the backfill')
  assert.equal(sweep.mock.callCount(), 1)
  const deadline = sweep.mock.calls[0].arguments[0].deadline
  assert.ok(deadline >= started + 50_000 && deadline <= Date.now() + 50_000)
})

test('a missing Authorization header returns 401 without any read or write', async () => {
  process.env.CRON_SECRET = secret
  const response = await GET(new Request('https://preview.example.test/mikka/api/cron/suggestions-reconcile'))
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(reconcile.mock.callCount(), 0)
  assert.equal(relay.mock.callCount(), 0, 'no relay access without the cron bearer')
  assert.equal(sweep.mock.callCount(), 0)
})

test('suggestions still finish when the sweep throws, and the reverse; each failure is logged without its message', async () => {
  process.env.CRON_SECRET = secret
  const errors = mock.method(console, 'error', () => {})
  sweep.mock.mockImplementation(async () => { throw new Error('token=sweep-secret') })
  let response = await GET(request())
  assert.equal(response.status, 502)
  assert.equal(reconcile.mock.callCount(), 1)
  assert.deepEqual(await response.json(), { ...result(), factoryMonitor: { enabled: true, scopes: 0, observed: 0, failed: 1, deferred: 0 }, officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'failed', officialGitHubRelay: 'ok' } })
  sweep.mock.mockImplementation(async () => sweepResult())
  reconcile.mock.mockImplementation(async () => { throw new Error('token=reconcile-secret') })
  sweep.mock.resetCalls()
  response = await GET(request())
  assert.equal(response.status, 502)
  assert.equal(sweep.mock.callCount(), 1, 'the sweep still runs when the backfill throws')
  assert.deepEqual(await response.json(), { factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'failed', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
  const logged = JSON.stringify(errors.mock.calls.map(c => c.arguments))
  assert.ok(logged.includes('factory monitor sweep failed') && logged.includes('suggestions reconcile failed'))
  assert.ok(!logged.includes('secret'), 'no error message is logged')
  errors.mock.restore()
})

test('a failing Factory monitor scope or a thrown sweep reports 502 and keeps the backfill result', async () => {
  process.env.CRON_SECRET = secret
  sweep.mock.mockImplementation(async () => ({ ...sweepResult(), failed: 1 }))
  let response = await GET(request())
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { ...result(), factoryMonitor: { ...sweepResult(), failed: 1 }, officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
  const errors = mock.method(console, 'error', () => {})
  sweep.mock.mockImplementation(async () => { throw new Error('password=hunter2 leaked?') })
  response = await GET(request())
  assert.equal(response.status, 502)
  assert.deepEqual((await response.json()).factoryMonitor, { enabled: true, scopes: 0, observed: 0, failed: 1, deferred: 0 })
  assert.ok(!JSON.stringify(errors.mock.calls).includes('hunter2'), 'the error message is not logged')
  errors.mock.restore()
})

test('a disabled Factory sweep leaves the status to the backfill', async () => {
  process.env.CRON_SECRET = secret
  sweep.mock.mockImplementation(async () => ({ enabled: false, scopes: 0, observed: 0, failed: 0, deferred: 0 }))
  const response = await GET(request())
  assert.equal(response.status, 200)
})


test('relay recovery is independent of both older branches and preserves their failures', async () => {
  process.env.CRON_SECRET = secret
  const logged = mock.method(console, 'error', () => {})
  try {
    reconcile.mock.mockImplementation(async () => { throw new Error('source-only-old-secret') })
    sweep.mock.mockImplementation(async () => { throw new Error('source-only-sweep-secret') })
    const response = await GET(request())
    assert.equal(response.status, 502)
    assert.equal(relay.mock.callCount(), 1)
    const result = await response.json()
    assert.deepEqual(result.officialGitHubRelay, relayResult())
    assert.deepEqual(result.outcome, { suggestions: 'failed', factoryMonitor: 'failed', officialGitHubRelay: 'ok' })
    assert.equal(JSON.stringify(logged.mock.calls).includes('source-only'), false)
  } finally { logged.mock.restore() }
})

test('a failed relay does not suppress backfill or Factory work and exports no raw cause', async () => {
  process.env.CRON_SECRET = secret
  relay.mock.mockImplementation(async () => { throw new Error('source-only-relay-secret') })
  const logged = mock.method(console, 'error', () => {})
  try {
    const response = await GET(request())
    assert.equal(response.status, 502)
    assert.equal(reconcile.mock.callCount(), 1); assert.equal(sweep.mock.callCount(), 1)
    const body = await response.json()
    assert.deepEqual(body.factoryMonitor, sweepResult())
    assert.equal(body.officialGitHubRelay.failed, 1)
    assert.deepEqual(body.outcome, { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'failed' })
    assert.equal(JSON.stringify(body).includes('source-only'), false)
    assert.equal(JSON.stringify(logged.mock.calls).includes('source-only'), false)
  } finally { logged.mock.restore() }
})
