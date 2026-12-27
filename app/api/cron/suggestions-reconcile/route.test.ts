import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { SpanStatusCode, context, propagation, trace, type Attributes } from '@opentelemetry/api'
import { SeverityNumber } from '@opentelemetry/api-logs'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs'
import { createApiHandler } from '@/apps/api/src/application'
import { beginRequestTrace } from '@/apps/api/runtime/request-trace'
import { createTracerProvider, SafeExporter } from '@/lib/tracing/node'
import { createLogProvider } from '@/lib/tracing/logs'
import { decodeOtlp } from '@/tests/mvp/trace-collector.mjs'
import type { ReconcileResult } from '@/lib/suggestions/reconcile'

const originalSecret = process.env.CRON_SECRET
const secret = 'source-only-cron-test-secret'
const completedGitHub = { configured: true, scanned: 30, failed: 27, redelivered: 25, errors: 0 }
const partialGitHub = { ...completedGitHub, redelivered: 24, errors: 1 }
const unconfiguredGitHub = { configured: false, scanned: 0, failed: 0, redelivered: 0, errors: 0 }
const result = (): ReconcileResult => ({ people: 2, read: { gmail: 3 }, failed: {}, reconnect: {}, deferred: 1, linear: { deliveries: 4, notifications: 2 }, github: { ...completedGitHub } })
const reconcile = mock.fn(async (_options: { deadline: number }) => result())
mock.module(new URL('../../../../lib/suggestions/reconcile.ts', import.meta.url).href, { namedExports: { reconcileSuggestions: reconcile } })
const sweepResult = () => ({ enabled: true, scopes: 2, observed: 3, failed: 0, deferred: 0 })
const sweep = mock.fn(async (_options: { deadline: number }) => sweepResult())
mock.module(new URL('../../../../lib/factory/monitor-cron.ts', import.meta.url).href, { namedExports: { runFactoryMonitorCron: sweep } })
const relayResult = () => ({ enabled: true, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 })
const relay = mock.fn(async (_options: { deadline: number }) => relayResult())
mock.module(new URL('../../../../lib/github/official-relay-recovery.ts', import.meta.url).href, { namedExports: { reconcileOfficialGitHubRelays: relay } })
let GET: typeof import('./route')['GET']
let app: ReturnType<typeof createApiHandler>
let provider: ReturnType<typeof createTracerProvider> | undefined
const exported: ReturnType<typeof decodeOtlp> = []
const wire: Buffer[] = []
const logMemory = new InMemoryLogRecordExporter()
const logs = createLogProvider({ endpoint: 'https://unused.test/i/v1/traces', token: 'unused', environment: 'dev', exporter: logMemory })
const disposed: Promise<void>[] = []
let malformed = 0
const collector = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/i/v1/traces')
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      assert.ok(size <= 1_000_000)
      chunks.push(bytes)
    }
    const bytes = Buffer.concat(chunks)
    wire.push(bytes)
    exported.push(...decodeOtlp(bytes, 'traces'))
    response.writeHead(200, { 'content-type': 'application/x-protobuf' })
    response.end(Buffer.alloc(0))
  } catch {
    malformed++
    response.writeHead(400)
    response.end('invalid fixture export')
  }
})
before(async () => {
  await new Promise<void>((resolve, reject) => { collector.once('error', reject); collector.listen(0, '127.0.0.1', resolve) })
  const port = (collector.address() as AddressInfo).port
  provider = createTracerProvider({
    exporter: new SafeExporter(new OTLPTraceExporter({ url: `http://127.0.0.1:${port}/i/v1/traces`, timeoutMillis: 1_000 })),
    sampleRate: 1, environment: 'dev', serverless: false, logger: logs.getLogger('test'),
  })
  provider.register()
  ;({ GET } = await import('./route'))
  app = createApiHandler([{
    path: '/mikka/api/cron/suggestions-reconcile', template: '/api/cron/suggestions-reconcile',
    source: 'app/api/cron/suggestions-reconcile/route.ts', methods: ['GET'], load: async () => ({ GET }),
  }], (request, route) => {
    const done = Promise.withResolvers<void>()
    disposed.push(done.promise)
    const active = beginRequestTrace(request, route)
    return { ...active, finish(status, error) { try { active.finish(status, error) } finally { done.resolve() } } }
  })
})
beforeEach(() => {
  reconcile.mock.mockImplementation(async () => result())
  reconcile.mock.resetCalls()
  relay.mock.mockImplementation(async () => relayResult())
  relay.mock.resetCalls()
  sweep.mock.mockImplementation(async () => sweepResult())
  sweep.mock.resetCalls()
  exported.length = 0; wire.length = 0; disposed.length = 0; malformed = 0
  logMemory.reset()
})
afterEach(async () => { await Promise.all([provider?.forceFlush(), logs.forceFlush()]) })
after(async () => {
  try { await Promise.all([provider?.shutdown(), logs.shutdown()]) } finally {
    collector.closeAllConnections()
    if (collector.listening) await new Promise<void>(resolve => collector.close(() => resolve()))
    trace.disable(); context.disable(); propagation.disable()
    if (originalSecret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = originalSecret
  }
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
  assert.equal(relay.mock.callCount(), 1)
  assert.equal(relay.mock.calls[0].arguments[0].deadline, deadline, 'relay recovery retains the same 40-second budget')
})

test('an unconfigured GitHub backfill reports 503 with the complete result', async () => {
  process.env.CRON_SECRET = secret
  const summary = result()
  summary.github = unconfiguredGitHub
  reconcile.mock.mockImplementation(async () => summary)
  const response = await GET(request())
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ...summary, factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
})

test('GitHub errors and caught source failures report 502 with the complete result', async () => {
  process.env.CRON_SECRET = secret
  for (const source of ['github-response', 'github-thrown', 'linear', 'composio', 'gmail']) {
    const summary = result()
    if (source === 'github-response') summary.github = partialGitHub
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
  assert.equal(relay.mock.callCount(), 1)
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

const prefix = 'mikka.cron.suggestions_reconcile.'
const outcomeAttributes = (attributes: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(attributes).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]))
type DiagnosticCase = {
  name: string
  suggestions?: ReconcileResult
  deferred?: boolean
  suggestionsThrows?: boolean
  factory?: ReturnType<typeof sweepResult>
  factoryThrows?: boolean
  relay?: ReturnType<typeof relayResult>
  relayThrows?: boolean
  relayExpected?: Record<string, string | number | boolean>
  status: number
  expected: Record<string, string | number | boolean>
}
const successfulRelayDiagnostics = {
  relay_settlement: 'fulfilled', relay_enabled: true, relay_claimed: 0,
  relay_delivered: 0, relay_failed: 0, relay_deferred: 0, relay_expired: 0, relay_purged: 0,
}
const successfulDiagnostics = {
  result: 'ok', suggestions_settlement: 'fulfilled', suggestions_failed: false,
  github_configured: true, github_errors: 0, factory_settlement: 'fulfilled',
  factory_enabled: true, factory_failed: 0, other_source_failed: false,
}
const deferredScan = { ...result(), github: { configured: true, scanned: 5_000, complete: false } } as const
const progressDiagnostics = {
  result: 'deferred', suggestions_settlement: 'fulfilled', suggestions_failed: false,
  github_configured: true, factory_settlement: 'fulfilled', factory_enabled: true, factory_failed: 0, other_source_failed: false,
}
const diagnostics: DiagnosticCase[] = [
  { name: 'successful work', status: 200, expected: successfulDiagnostics },
  { name: 'GitHub scan in progress', suggestions: deferredScan, deferred: true, status: 202, expected: progressDiagnostics },
  { name: 'GitHub progress cannot mask a Factory failure', suggestions: deferredScan, deferred: true,
    factory: { ...sweepResult(), failed: 1 }, status: 502, expected: { ...progressDiagnostics, result: 'failed', factory_failed: 1 } },
  { name: 'no due work', suggestions: { ...result(), people: 0, read: {}, deferred: 0, github: { configured: true, scanned: 0, failed: 0, redelivered: 0, errors: 0 } }, factory: { enabled: true, scopes: 0, observed: 0, failed: 0, deferred: 0 }, status: 200, expected: successfulDiagnostics },
  { name: 'unconfigured GitHub', suggestions: { ...result(), github: unconfiguredGitHub }, status: 503, expected: { ...successfulDiagnostics, result: 'unconfigured', github_configured: false } },
  { name: 'missing GitHub result', suggestions: { ...result(), github: null }, status: 503, expected: { result: 'unconfigured', suggestions_settlement: 'fulfilled', suggestions_failed: false, other_source_failed: false, factory_settlement: 'fulfilled', factory_enabled: true, factory_failed: 0 } },
  { name: 'GitHub partial delivery', suggestions: { ...result(), github: partialGitHub }, status: 502, expected: { ...successfulDiagnostics, result: 'failed', github_errors: 1 } },
  ...(['github', 'composio', 'gmail', 'notion'] as const).map(source => ({
    name: `${source} failure bucket`, suggestions: { ...result(), failed: { [source]: 2 } }, status: 502,
    expected: { ...successfulDiagnostics, result: 'failed', suggestions_failed: true, [`failed_${source}`]: 2 },
  })),
  { name: 'an unrecognized source without its name', suggestions: { ...result(), failed: { PRIVATE_SOURCE_NAME: 1 } }, status: 502, expected: { ...successfulDiagnostics, result: 'failed', suggestions_failed: true, other_source_failed: true } },
  { name: 'reconnect and deferred work', suggestions: { ...result(), reconnect: { notion: 1 }, deferred: 4, overran: 1 }, status: 200, expected: successfulDiagnostics },
  { name: 'Factory partial failure', factory: { ...sweepResult(), failed: 1 }, status: 502, expected: { ...successfulDiagnostics, result: 'failed', factory_failed: 1 } },
  { name: 'relay partial failure is distinct from another branch failure', relay: { ...relayResult(), failed: 2 }, relayExpected: { ...successfulRelayDiagnostics, relay_failed: 2 }, status: 502, expected: { ...successfulDiagnostics, result: 'failed' } },
  { name: 'relay rejection without fallback telemetry counts', relayThrows: true, relayExpected: { relay_settlement: 'rejected' }, status: 502, expected: { ...successfulDiagnostics, result: 'failed' } },
  { name: 'successful relay recovery remains visible when Gmail fails', suggestions: { ...result(), failed: { gmail: 1 } }, relay: { ...relayResult(), claimed: 1, delivered: 1 }, relayExpected: { ...successfulRelayDiagnostics, relay_claimed: 1, relay_delivered: 1 }, status: 502, expected: { ...successfulDiagnostics, result: 'failed', suggestions_failed: true, failed_gmail: 1 } },
  { name: 'relay delivery, retry and retention counts remain independent', relay: { ...relayResult(), claimed: 4, delivered: 2, failed: 1, deferred: 1, expired: 2, purged: 3 }, relayExpected: { relay_settlement: 'fulfilled', relay_enabled: true, relay_claimed: 4, relay_delivered: 2, relay_failed: 1, relay_deferred: 1, relay_expired: 2, relay_purged: 3 }, status: 502, expected: { ...successfulDiagnostics, result: 'failed' } },
  { name: 'disabled relay does not look like an unobserved branch', relay: { ...relayResult(), enabled: false }, relayExpected: { ...successfulRelayDiagnostics, relay_enabled: false }, status: 200, expected: successfulDiagnostics },
  { name: 'invalid relay counters are omitted without altering its response', relay: { ...relayResult(), claimed: -1, delivered: 0.5, deferred: Number.MAX_SAFE_INTEGER + 1, expired: 1, purged: 2 }, relayExpected: { relay_settlement: 'fulfilled', relay_enabled: true, relay_failed: 0, relay_expired: 1, relay_purged: 2 }, status: 200, expected: successfulDiagnostics },
  { name: 'disabled Factory', factory: { enabled: false, scopes: 0, observed: 0, failed: 0, deferred: 0 }, status: 200, expected: { ...successfulDiagnostics, factory_enabled: false } },
  { name: 'suggestions rejection without invented counts', suggestionsThrows: true, status: 502, expected: { result: 'failed', suggestions_settlement: 'rejected', factory_settlement: 'fulfilled', factory_enabled: true, factory_failed: 0 } },
  { name: 'Factory rejection without fallback counts', factoryThrows: true, status: 502, expected: { result: 'failed', suggestions_settlement: 'fulfilled', suggestions_failed: false, github_configured: true, github_errors: 0, other_source_failed: false, factory_settlement: 'rejected' } },
  { name: 'both rejected', suggestionsThrows: true, factoryThrows: true, status: 502, expected: { result: 'failed', suggestions_settlement: 'rejected', factory_settlement: 'rejected' } },
  { name: 'all three branches rejected without invented work counts', suggestionsThrows: true, factoryThrows: true, relayThrows: true, relayExpected: { relay_settlement: 'rejected' }, status: 502, expected: { result: 'failed', suggestions_settlement: 'rejected', factory_settlement: 'rejected' } },
  { name: 'independent partial failures', suggestions: { ...result(), failed: { gmail: 1, notion: 2 } }, factory: { ...sweepResult(), failed: 3 }, status: 502, expected: { ...successfulDiagnostics, result: 'failed', suggestions_failed: true, failed_gmail: 1, failed_notion: 2, factory_failed: 3 } },
]

for (const item of diagnostics) test(`cron outcome OTLP: ${item.name}`, async () => {
  process.env.CRON_SECRET = secret
  const summary = item.suggestions ?? result()
  const factory = item.factory ?? sweepResult()
  const officialGitHubRelay = item.relay ?? relayResult()
  reconcile.mock.mockImplementation(async () => {
    if (item.suggestionsThrows) throw new Error('PRIVATE_ERROR_BODY alice@example.test https://private.test/?token=PRIVATE_TOKEN')
    return summary
  })
  sweep.mock.mockImplementation(async () => {
    if (item.factoryThrows) throw new Error('PRIVATE_FACTORY_ERROR user-private-account')
    return factory
  })
  relay.mock.mockImplementation(async () => {
    if (item.relayThrows) throw new Error('PRIVATE_RELAY_ERROR token=PRIVATE_RELAY_TOKEN')
    return officialGitHubRelay
  })
  const errors = mock.method(console, 'error', () => {})
  try {
    const response = await app.fetch(request())
    assert.equal(response.status, item.status)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      ...(item.suggestionsThrows ? {} : summary),
      factoryMonitor: item.factoryThrows ? { enabled: true, scopes: 0, observed: 0, failed: 1, deferred: 0 } : factory,
      officialGitHubRelay: item.relayThrows ? { enabled: true, claimed: 0, delivered: 0, failed: 1, deferred: 0, expired: 0, purged: 0 } : officialGitHubRelay,
      outcome: { suggestions: item.suggestionsThrows ? 'failed' : item.deferred ? 'deferred' : 'ok', factoryMonitor: item.factoryThrows ? 'failed' : 'ok', officialGitHubRelay: item.relayThrows ? 'failed' : 'ok' },
    })
    await Promise.all(disposed)
    await provider!.forceFlush()
    assert.equal(malformed, 0)
    const jobs = exported.filter(span => span.name === 'cron:suggestions-reconcile')
    const parents = exported.filter(span => span.name === 'GET /api/cron/suggestions-reconcile')
    assert.equal(jobs.length, 1, 'the original cronJob must own the diagnostic fields')
    assert.equal(parents.length, 1, 'the actual API request must own the parent span')
    const [job] = jobs, [parent] = parents
    assert.equal(job.parentSpanId, parent.spanId)
    assert.equal(job.traceId, parent.traceId)
    const expected = { ...item.expected, ...(item.relayExpected ?? successfulRelayDiagnostics) }
    assert.deepEqual(outcomeAttributes(job.attributes), expected)
    await logs.forceFlush()
    const jobLogs = logMemory.getFinishedLogRecords().filter(record => record.spanContext?.spanId === job.spanId)
    assert.equal(jobLogs.length, item.status === 502 ? 1 : 0, 'only a 502 emits a stage log for the cron span')
    if (item.status === 502) {
      const [record] = jobLogs
      assert.equal(record.spanContext?.traceId, job.traceId)
      assert.equal(record.body, 'mikka.stage.failed')
      assert.equal(record.severityNumber, SeverityNumber.ERROR)
      assert.equal(record.attributes['mikka.stage'], job.name)
      assert.deepEqual(outcomeAttributes(record.attributes), expected)
      assert.doesNotMatch(JSON.stringify([record.body, record.attributes]), /PRIVATE_|alice@example|user-private-account|source-only-cron-test-secret/)
    }
    assert.equal(job.status, item.status === 502 ? SpanStatusCode.ERROR : SpanStatusCode.UNSET)
    assert.equal(parent.status, item.status >= 500 ? 2 : 0)
    assert.equal(Object.keys(parent.attributes).some(key => key.startsWith(prefix)), false, 'do not duplicate the job result on its parent')
    const payload = Buffer.concat(wire).toString('utf8')
    assert.doesNotMatch(payload, /PRIVATE_|alice@example|user-private-account|source-only-cron-test-secret/)
    assert.equal(reconcile.mock.callCount(), 1)
    assert.equal(sweep.mock.callCount(), 1)
    assert.equal(relay.mock.callCount(), 1)
  } finally { errors.mock.restore() }
})

for (const configured of [true, false]) test(`cron outcome OTLP: authorization refusal has no work counts (configured=${configured})`, async () => {
  if (configured) process.env.CRON_SECRET = secret
  else delete process.env.CRON_SECRET
  const response = await app.fetch(new Request('https://preview.example.test/mikka/api/cron/suggestions-reconcile'))
  assert.equal(response.status, configured ? 401 : 503)
  await response.text()
  await Promise.all(disposed)
  await provider!.forceFlush()
  assert.equal(malformed, 0)
  assert.ok(exported.some(span => span.name === 'cron:suggestions-reconcile'))
  assert.equal(exported.some(span => Object.keys(span.attributes).some(key => key.startsWith(prefix))), false)
  assert.equal(reconcile.mock.callCount(), 0)
  assert.equal(relay.mock.callCount(), 0, 'no relay access without the cron bearer')
  assert.equal(sweep.mock.callCount(), 0)
})

test('cron outcome: unavailable tracing leaves the same business response', async () => {
  process.env.CRON_SECRET = secret
  trace.disable()
  try {
    const response = await app.fetch(request())
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ...result(), factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
    await Promise.all(disposed)
    await provider!.forceFlush()
    assert.equal(exported.length, 0)
    assert.equal(reconcile.mock.callCount(), 1)
    assert.equal(sweep.mock.callCount(), 1)
    assert.equal(relay.mock.callCount(), 1)
  } finally { assert.equal(trace.setGlobalTracerProvider(provider!), true) }
})

test('cron outcome: a throwing observer preserves the response, budgets and work counts', async () => {
  process.env.CRON_SECRET = secret
  const summary = { ...result(), github: partialGitHub }
  let diagnosticWrites = 0, targetSpanId = ''
  let restore = () => {}
  reconcile.mock.mockImplementation(async () => {
    const span = trace.getActiveSpan()
    assert.ok(span, 'the real active cron span must exist')
    assert.ok(span.isRecording(), 'inject only into the real active cron span')
    targetSpanId = span.spanContext().spanId
    const original = span.setAttributes.bind(span)
    const setter = mock.method(span, 'setAttributes', (attributes: Attributes) => {
      if (Object.keys(attributes).some(key => key.startsWith(prefix))) {
        diagnosticWrites++
        throw new Error('PRIVATE_OBSERVER_FAILURE')
      }
      return original(attributes)
    })
    restore = () => setter.mock.restore()
    return summary
  })
  try {
    const started = Date.now()
    const response = await app.fetch(request())
    const finished = Date.now()
    assert.equal(response.status, 502)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { ...summary, factoryMonitor: sweepResult(), officialGitHubRelay: relayResult(), outcome: { suggestions: 'ok', factoryMonitor: 'ok', officialGitHubRelay: 'ok' } })
    assert.equal(diagnosticWrites, 1, 'the original observer must attempt the failing SDK write')
    assert.equal(reconcile.mock.callCount(), 1)
    assert.equal(sweep.mock.callCount(), 1)
    assert.equal(relay.mock.callCount(), 1)
    const suggestionsDeadline = reconcile.mock.calls[0].arguments[0].deadline
    const factoryDeadline = sweep.mock.calls[0].arguments[0].deadline
    assert.ok(suggestionsDeadline >= started + 40_000 && suggestionsDeadline <= finished + 40_000)
    assert.equal(factoryDeadline - suggestionsDeadline, 10_000, 'both original budgets share the same start')
    assert.equal(relay.mock.calls[0].arguments[0].deadline, suggestionsDeadline, 'observer failure leaves the relay budget unchanged')
    await Promise.all(disposed)
    await provider!.forceFlush()
    assert.equal(malformed, 0)
    const jobs = exported.filter(span => span.name === 'cron:suggestions-reconcile')
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].spanId, targetSpanId, 'the injected span must be the original exported cron span')
    assert.equal(jobs[0].status, 0)
    assert.equal(Object.keys(jobs[0].attributes).some(key => key.startsWith(prefix)), false)
    assert.doesNotMatch(Buffer.concat(wire).toString('utf8'), /PRIVATE_OBSERVER_FAILURE/)
  } finally { restore() }
})
