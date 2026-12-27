import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { trace } from '@opentelemetry/api'
import { databaseSignals, operationalAlertAssessment, internalSink, notifyAlerts, recordProbeFailure, requestAlertAssessment, requestOutcomes, requestSlis, WINDOW_MS } from './monitor.mjs'
import { withRequestLog } from '../../lib/request-log.ts'

const now = Date.parse('2026-10-31T12:00:00Z')
const start = (id, route = '/api/auth/[...all]') => ({ msg: 'api_request_started', invocationId: id, route, timestamp: new Date(now - 180_000).toISOString() })
const end = (id, status, durationMs = 500) => ({ ...start(id), msg: 'api_request', status, durationMs })

test('unrecognized probe errors remain unknown and cannot serialize provider data', async t => {
  const logged = [], privateMarker = 'private-provider-data-never-exported'
  t.mock.method(console, 'error', (...values) => logged.push(values))
  const hostile = Object.defineProperties({}, {
    code: { get() { throw Error(privateMarker) } },
    message: { get() { throw Error(privateMarker) } },
    toJSON: { get() { throw Error(privateMarker) } },
  })
  for (const failure of [null, privateMarker, Error(privateMarker), { code: privateMarker }, { code: 'XX999' }, { code: 42703 }, hostile]) {
    logged.length = 0
    let rejected = false
    try { await databaseSignals({ async connect() { throw failure } }) }
    catch (error) { rejected = true; assert.equal(error, failure) }
    assert.equal(rejected, true, 'connection failures retain their original rejection')
    assert.deepEqual(logged, [['[ops] database probe failed', { stage: 'connect', code: 'unknown' }]])
    assert.ok(!JSON.stringify(logged).includes(privateMarker))
  }
  let reads = 0
  const changing = { get code() { return ++reads === 1 ? '42703' : privateMarker } }
  logged.length = 0
  await assert.rejects(databaseSignals({ async connect() { throw changing } }), error => error === changing)
  assert.deepEqual(logged, [['[ops] database probe failed', { stage: 'connect', code: '42703' }]])
  assert.equal(reads, 1)
})

test('broken diagnostics cannot turn a failed probe into success or prevent rollback and release', async t => {
  t.mock.method(trace, 'getActiveSpan', () => { throw Error('telemetry-failed') })
  t.mock.method(console, 'error', () => { throw Error('logging-failed') })
  const failure = { code: '42703' }, statements = []
  let released = 0
  const client = {
    async query(sql) {
      statements.push(sql)
      if (sql.startsWith('SELECT')) throw failure
    },
    release() { released++ },
  }
  assert.deepEqual(await databaseSignals({ async connect() { return client } }), { databaseAvailable: 0 })
  assert.equal(statements.at(-1), 'ROLLBACK')
  assert.equal(released, 1)
  await assert.rejects(databaseSignals({ async connect() { throw failure } }), error => error === failure)
})

test('outcome coverage distinguishes legitimate empty work from errors, missing completion and legacy logs', () => {
  const result = requestOutcomes([
    start('empty'), { ...end('empty', 200), outcome: 'empty', body: 'SECRET' },
    start('work'), { ...end('work', 202), outcome: 'work' },
    start('ignored'), { ...end('ignored', 204), outcome: 'ignored' },
    start('failed'), { ...end('failed', 500), outcome: 'empty' },
    start('killed'), start('legacy'), end('legacy', 200),
    { ...end('orphan', 200), outcome: 'empty' },
    { ...end('old', 200), outcome: 'empty', timestamp: new Date(now - WINDOW_MS - 1).toISOString() },
    { ...end('undated', 200), outcome: 'empty', timestamp: undefined },
    'malformed',
  ], now)
  assert.deepEqual(result['/api/auth/[...all]'], { count: 7, completed: 5, empty: 1, work: 1, ignored: 1, unknown: 4, emptyRatio: 1 / 3, coverage: 3 / 7, unwindowed: 1 })
  assert.ok(!JSON.stringify(result).includes('SECRET'))
  const unknown = requestOutcomes([start('no-end', '/v1/devices/[deviceId]/commands')], now)['/v1/devices/[deviceId]/commands']
  assert.equal(unknown.emptyRatio, null)
  assert.equal(unknown.coverage, 0)
  const undated = requestOutcomes([{ msg: 'api_request', route: '/legacy', outcome: 'empty' }], now)['/legacy']
  assert.equal(undated.count, 0)
  assert.equal(undated.emptyRatio, null)
  assert.equal(undated.coverage, null)
  assert.deepEqual(requestOutcomes([], now), {})
})

test('started, failed, 429 and overdue unfinished requests share the denominator; raw payloads never enter metrics', () => {
  const result = requestSlis([start('ok'), end('ok', 200), start('failed'), end('failed', 500), start('limited'), end('limited', 429), start('killed'),
    { ...start('fresh'), timestamp: new Date(now - 1_000).toISOString() }, { ...start('outside'), timestamp: new Date(now - 3_600_000).toISOString() },
    { ...end('orphan', 200), body: 'SECRET' }, 'malformed'], now)
  assert.deepEqual(result.login, { total: 4, successful: 1, timedOut: 1, rateLimited: 1, successRatio: .25, p95Ms: 500 })
  assert.ok(!JSON.stringify(result).includes('SECRET'))
  const { alerts } = operationalAlertAssessment({ requests: result, database: { databaseAvailable: 1, staleWake: 2, uncertainEffect: 1, dueTotal: 2, dueSuccessful: 1, dispatchTotal: 2, dispatchStarted: 0 } })
  assert.deepEqual(alerts.map(alert => alert.id), ['staleWake', 'uncertainEffect', 'due-on-time', 'dispatch-start', 'login-request-success'])
  assert.equal(operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 0 } }).alerts[0].id, 'database-unavailable')
})

test('real internal HTTP sink receives one firing and recovery; failed sink remains visible and retryable', async () => {
  const received = []
  let refuse = false
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk
    received.push(JSON.parse(body)); response.writeHead(refuse ? 503 : 204); response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try {
    const sink = `http://127.0.0.1:${server.address().port}/internal-alerts`
    const { alerts } = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 0 } })
    let result = await notifyAlerts(alerts, { sink, now })
    assert.equal(result.healthy, true); assert.equal(received.length, 1)
    result = await notifyAlerts(alerts, { sink, now: now + 60_000, state: result.state })
    assert.equal(received.length, 1)
    result = await notifyAlerts([], { sink, now: now + 120_000, state: result.state })
    assert.equal(received.at(-1).state, 'resolved')
    refuse = true
    result = await notifyAlerts(alerts, { sink, now: now + 180_000, state: result.state })
    assert.equal(result.healthy, false)
    const before = received.length
    result = await notifyAlerts(alerts, { sink, now: now + 180_001, state: result.state })
    assert.equal(received.length, before + 1); assert.equal(result.healthy, false)
    refuse = false
    result = await notifyAlerts(alerts, { sink, now: now + 180_002, state: result.state })
    assert.equal(result.healthy, true)
    assert.deepEqual(Object.keys(received[0]).sort(), ['action', 'id', 'observedAt', 'owner', 'runbook', 'state', 'value', 'version'])
    const failed = requestAlertAssessment({ login: { total: 1, successRatio: 0, p95Ms: 12000 } })
    result = await notifyAlerts(failed.alerts, { state: result.state, assessed: failed.assessed, sink, now })
    assert.equal(result.state['database-unavailable'].active, true)
    assert.ok(result.deliveries.every(item => item.state === 'firing'))
    const missing = requestAlertAssessment({})
    result = await notifyAlerts(missing.alerts, { state: result.state, assessed: missing.assessed, sink, now })
    assert.equal(result.deliveries.length, 0)
    assert.equal(result.state['login-request-latency'].active, true)
    const recovered = requestAlertAssessment({ login: { total: 100, successRatio: .99, p95Ms: 10000 } })
    result = await notifyAlerts(recovered.alerts, { state: result.state, assessed: recovered.assessed, sink, now })
    assert.deepEqual(result.deliveries.map(item => [item.id, item.state]), [
      ['login-request-success', 'resolved'], ['login-request-latency', 'resolved'],
    ])
    assert.equal(result.state['database-unavailable'].active, true)
    await assert.rejects(notifyAlerts(failed.alerts, { assessed: [], sink, now }), /OutsideAssessment/)
  } finally { await new Promise(resolve => server.close(resolve)) }
  for (const url of ['https://example.com/alerts', 'http://localhost/alerts', 'http://user:secret@127.0.0.1/alerts']) assert.throws(() => internalSink(url), /opsInternalSinkRequired/)
})

test('real HTTP status and failure logs feed the request SLI without copying request data', async () => {
  const lines = [], marker = 'never-log-request-or-provider-data'
  const handler = withRequestLog('/api/coordinator/messages', async request => {
    if (new URL(request.url).pathname === '/failed') throw Error(marker)
    return new Response(null, { status: new URL(request.url).pathname === '/limited' ? 429 : 200 })
  }, line => lines.push(line))
  const server = createServer(async (request, response) => {
    try {
      const result = await handler(new Request(`http://127.0.0.1${request.url}`, { headers: request.headers }))
      response.writeHead(result.status); response.end()
    } catch { response.writeHead(500); response.end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    for (const [path, status] of [['/ok', 200], ['/limited', 429], ['/failed', 500]])
      assert.equal((await fetch(`${origin}${path}?sensitive=${marker}`, { headers: { authorization: `Bearer ${marker}`, cookie: `session=${marker}` } })).status, status)
    // Observe the source logger's actual start/completion pairs in an eligible
    // window; this is an HTTP component fixture, not a real provider/business run.
    const metric = requestSlis(lines, Date.now() + 180_000).chat
    assert.equal(metric.total, 3); assert.equal(metric.successful, 1); assert.equal(metric.rateLimited, 1); assert.equal(metric.timedOut, 0)
    assert.equal(metric.successRatio, 1 / 3)
    assert.equal(operationalAlertAssessment({ requests: { chat: metric }, database: { databaseAvailable: 1 } }).alerts[0].id, 'chat-request-success')
    assert.ok(!lines.join('\n').includes(marker))
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('database health and each SLO denominator determine which alert recoveries can be assessed', () => {
  const unavailable = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 0 } })
  assert.deepEqual(unavailable.assessed, ['database-unavailable'])
  const empty = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 1, staleWake: 0, dispatchTotal: 0, dispatchStarted: 0 } })
  assert.deepEqual(empty.assessed, ['database-unavailable', 'staleWake'])
  const terminal = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 1, staleWake: 0, exhaustedWake: 44 } })
  assert.deepEqual(terminal.assessed, ['database-unavailable', 'staleWake'])
  assert.deepEqual(terminal.alerts, [])
  const recovered = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 1, dispatchTotal: 1, dispatchStarted: 1 } })
  assert.ok(recovered.assessed.includes('dispatch-start'))
  assert.deepEqual(recovered.alerts, [])
})

test('recordProbeFailure extracts closed codes from cause chains and enforces closed stage allowlist', t => {
  const logged = [], privateMarker = 'private-stage-or-cause-secret'
  t.mock.method(console, 'error', (...values) => logged.push(values))

  const wrappedLock = new Error(privateMarker, { cause: Object.assign(new Error(privateMarker), { code: '55P03' }) })
  const nestedTable = new Error(privateMarker, { cause: new Error(privateMarker, { cause: { code: '42P01' } }) })
  const conflict = new Error(privateMarker, { cause: Object.assign(new Error('opsMonitorStateConflict'), { code: 'opsMonitorStateConflict' }) })
  const unknownOuter = { code: 'XX999', cause: { code: '42703' } }
  const circular = {}
  circular.cause = circular
  const hostileCause = Object.defineProperty({}, 'cause', { get() { throw new Error(privateMarker) } })

  recordProbeFailure(wrappedLock, 'read_state')
  recordProbeFailure(nestedTable, 'persist')
  recordProbeFailure(conflict, 'persist')
  recordProbeFailure(unknownOuter, 'read_state')
  recordProbeFailure(circular, 'persist')
  recordProbeFailure(hostileCause, 'read_state')
  recordProbeFailure({ code: '42501' }, privateMarker)

  assert.deepEqual(logged, [
    ['[ops] database probe failed', { stage: 'read_state', code: '55P03' }],
    ['[ops] database probe failed', { stage: 'persist', code: '42P01' }],
    ['[ops] database probe failed', { stage: 'persist', code: 'opsMonitorStateConflict' }],
    ['[ops] database probe failed', { stage: 'read_state', code: 'unknown' }],
    ['[ops] database probe failed', { stage: 'persist', code: 'unknown' }],
    ['[ops] database probe failed', { stage: 'read_state', code: 'unknown' }],
    ['[ops] database probe failed', { stage: 'unknown', code: '42501' }],
  ])
  assert.ok(!JSON.stringify(logged).includes(privateMarker))
})
