import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { internalSink, notifyAlerts, operationalAlertAssessment } from '../../scripts/ops/monitor.mjs'
import { applicationEnvironment } from '@mikka/cloudflare-api-ingress/environment'
import { configureOpsAlertForwarder } from './ops-alert-forwarder.mjs'

const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/FIXTURE_ONLY'
const now = Date.parse('2026-11-21T12:00:00Z')

test('hosted monitor sends firing and recovery through loopback and retries provider failure', async t => {
  const env = applicationEnvironment({ OPS_ALERT_SLACK_WEBHOOK_URL: webhook })
  env.OPS_ALERT_FORWARDER_STATE_FILE = `/tmp/ops-alert-forwarder-first-${process.pid}-${Math.random().toString(16).slice(2)}.json`
  const realFetch = globalThis.fetch, sent = []
  let status = 429
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(String(url), webhook)
    assert.equal(options.redirect, 'error')
    assert.equal(options.method, 'POST')
    sent.push(JSON.parse(options.body))
    return Promise.resolve(new Response('provider response must not be copied', { status }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.equal(internalSink(sink).hostname, '127.0.0.1')
  assert.equal(Object.hasOwn(env, 'OPS_ALERT_SLACK_WEBHOOK_URL'), false)
  const { alerts, assessed } = operationalAlertAssessment({ requests: {}, database: { databaseAvailable: 0 } })
  const [alert] = alerts
  const notify = (events, state, time) => notifyAlerts(events, { assessed, state, now: time, sink, fetchImpl: realFetch })
  const firing = [{ ...alert, action: 'private data', runbook: 'https://untrusted.example/<@channel>' }]
  const failed = await notify(firing, {}, now)
  assert.equal(failed.healthy, false)
  assert.equal(failed.state[alert.id].lastSent, undefined)
  status = 200
  const retried = await notify(firing, failed.state, now + 1)
  assert.equal(retried.healthy, true)
  assert.equal(retried.state[alert.id].lastSent, now + 1)
  assert.equal((await notify([], retried.state, now + 2)).healthy, true)
  assert.equal(sent.length, 3)
  assert.match(sent[1].text, /FIRING.*database-unavailable/)
  assert.match(sent[2].text, /RESOLVED.*database-unavailable/)
  assert.doesNotMatch(JSON.stringify(sent), /private data|untrusted\.example|provider response|FIXTURE_ONLY/)
})

test('relay is opt-in and rejects an invalid destination without retaining it in the error', async () => {
  const env = applicationEnvironment({})
  assert.equal(await configureOpsAlertForwarder(env), undefined)
  assert.equal(env.OPS_INTERNAL_ALERT_SINK, undefined)
  for (const bad of ['http://hooks.slack.com/services/T/B/TEST', 'https://hooks.slack.com.example/services/T/B/TEST',
    'https://hooks.slack.com/services/T/B/TEST?destination=example', 'https://hooks.slack.com/services/T/B/TEST\n']) {
    await assert.rejects(configureOpsAlertForwarder({ OPS_ALERT_SLACK_WEBHOOK_URL: bad }), { message: 'opsAlertSlackWebhookInvalid' })
  }
})

test('only bounded JSON at the private loopback path reaches the provider', async t => {
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: `/tmp/ops-alert-forwarder-bounded-${process.pid}-${Math.random().toString(16).slice(2)}.json` }
  const realFetch = globalThis.fetch
  const outbound = t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('ok')))
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const headers = { 'content-type': 'application/json' }
  const event = { version: 1, id: 'bad id <@channel>', state: 'firing', observedAt: new Date(now).toISOString(), value: 1 }
  assert.equal((await realFetch(new URL('/alerts', sink), { method: 'POST', headers, body: JSON.stringify(event) })).status, 404)
  const emptyReceipt = await realFetch(sink)
  assert.equal(emptyReceipt.status, 200)
  assert.deepEqual(await emptyReceipt.json(), { version: 1, activeAlerts: [], activeAlertDetails: {}, resolvedAlerts: {} })
  assert.equal((await realFetch(sink, { method: 'POST', headers, body: '{' })).status, 400)
  assert.equal((await realFetch(sink, { method: 'POST', headers, body: JSON.stringify(event) })).status, 400)
  const chunks = new ReadableStream({ start(c) { c.enqueue(Buffer.alloc(4097, 32)); c.close() } })
  assert.equal((await realFetch(sink, { method: 'POST', headers, body: chunks, duplex: 'half' })).status, 413)
  assert.equal(outbound.mock.callCount(), 0)
})

test('existing receiver deduplicates repeated firing and ignores out-of-order recovery', async t => {
  const stateFile = `/tmp/ops-alert-forwarder-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => {
    sent.push(true)
    return Promise.resolve(new Response('ok', { status: 200 }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const post = event => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const activeAlerts = async () => (await (await realFetch(sink)).json()).activeAlerts
  const at = Date.parse('2026-11-30T10:00:00Z')
  const firing = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 }
  assert.equal((await post(firing)).status, 204)
  assert.equal((await post({ ...firing, observedAt: new Date(at + 60_000).toISOString() })).status, 204)
  assert.equal(sent.length, 1, 'the repeated active incident is acknowledged without a second provider incident')
  assert.deepEqual(await activeAlerts(), ['database-unavailable'])
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 30_000).toISOString() })).status, 409)
  assert.equal(sent.length, 1, 'a recovery older than the latest firing observation cannot close the incident')
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at - 1).toISOString() })).status, 409)
  assert.equal(sent.length, 1, 'an out-of-order recovery cannot close the active incident')
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 120_000).toISOString() })).status, 204)
  assert.equal(sent.length, 2)
  assert.deepEqual(await activeAlerts(), [])
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 121_000).toISOString() })).status, 204)
  assert.equal(sent.length, 2, 'duplicate recovery is idempotent')
  assert.equal((await post({ ...firing, observedAt: new Date(at + 180_000).toISOString() })).status, 204)
  assert.equal(sent.length, 3, 'a new firing after a valid recovery is a new incident')
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 240_000).toISOString() })).status, 204)
  assert.equal(sent.length, 4)
  const receipt = await (await realFetch(sink)).json()
  const history = receipt.resolvedAlerts['database-unavailable']
  assert.deepEqual(history.map(({ incidentSince, resolvedAt }) => ({ incidentSince, resolvedAt })), [
    { incidentSince: new Date(at).toISOString(), resolvedAt: new Date(at + 120_000).toISOString() },
    { incidentSince: new Date(at + 180_000).toISOString(), resolvedAt: new Date(at + 240_000).toISOString() },
  ], 'later incidents must not hide earlier recovery receipts')
  assert.notEqual(history[0].incidentId, history[1].incidentId, 'each incident has an independent identity')
})

test('first valid recovery without receiver state is forwarded once and then deduplicated', async t => {
  const stateFile = `/tmp/ops-alert-forwarder-upgrade-${process.pid}-${Math.random().toString(16).slice(2)}.json`
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => {
    sent.push(true)
    return Promise.resolve(new Response('ok', { status: 200 }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const post = event => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const at = Date.parse('2026-11-30T11:00:00Z')
  const resolved = { version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at).toISOString() }
  assert.equal((await post(resolved)).status, 204)
  assert.equal(sent.length, 1, 'an upgraded receiver must not drop the first valid recovery')
  assert.equal((await post({ ...resolved, observedAt: new Date(at + 1_000).toISOString() })).status, 204)
  assert.equal(sent.length, 1, 'the recorded recovery remains idempotent')
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at + 120_000).toISOString(), value: 1 })).status, 204)
  assert.equal(sent.length, 2, 'a later firing is a new incident')
})

test('an accepted recovery is not sent again while its receipt write is retrying', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-write-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await chmod(directory, 0o700).catch(() => {}); await rm(directory, { recursive: true, force: true }) })
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => {
    sent.push(true)
    return Promise.resolve(new Response('ok', { status: 200 }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const post = event => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const at = Date.parse('2026-11-30T12:00:00Z')
  const firing = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 }
  const resolved = { version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 60_000).toISOString() }
  assert.equal((await post(firing)).status, 204)
  assert.equal(sent.length, 1)
  await chmod(directory, 0o500)
  assert.equal((await post(resolved)).status, 502, 'Slack accepted the recovery but the receipt write failed')
  assert.equal(sent.length, 2)
  const retryResolved = { ...resolved, observedAt: new Date(at + 120_000).toISOString() }
  assert.equal((await post(retryResolved)).status, 502, 'the same logical recovery remains unpersisted while writes fail')
  assert.equal(sent.length, 2, 'retrying persistence must not send the accepted recovery again')
  await chmod(directory, 0o700)
  assert.equal((await post({ ...retryResolved, observedAt: new Date(at + 180_000).toISOString() })).status, 204)
  assert.equal(sent.length, 2)
  assert.deepEqual((await (await realFetch(sink)).json()).activeAlerts, [])
})

test('pending firing receipts remain visible to recovery reconciliation while writes fail', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-pending-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await chmod(directory, 0o700).catch(() => {}); await rm(directory, { recursive: true, force: true }) })
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => {
    sent.push(true)
    return Promise.resolve(new Response('ok', { status: 200 }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const post = event => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const receipt = () => realFetch(sink).then(response => response.json())
  const at = Date.parse('2026-11-30T13:00:00Z')
  await chmod(directory, 0o500)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 })).status, 502)
  assert.equal(sent.length, 1)
  assert.deepEqual((await receipt()).activeAlerts, ['database-unavailable'], 'a provider-accepted firing stays visible while its durable write retries')
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 60_000).toISOString() })).status, 502)
  assert.equal(sent.length, 2)
  await chmod(directory, 0o700)
  assert.deepEqual((await receipt()).activeAlerts, [], 'a receipt read flushes the accepted overlay once storage recovers')
  assert.equal(sent.length, 2)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 120_000).toISOString() })).status, 204)
  assert.equal(sent.length, 2)
})

test('a failed suppressed-firing watermark write still rejects older recovery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-watermark-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await chmod(directory, 0o700).catch(() => {}); await rm(directory, { recursive: true, force: true }) })
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => {
    sent.push(true)
    return Promise.resolve(new Response('ok', { status: 200 }))
  })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  const post = event => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const at = Date.parse('2026-11-30T14:00:00Z')
  const firing = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 }
  assert.equal((await post(firing)).status, 204)
  assert.equal(sent.length, 1)
  await chmod(directory, 0o500)
  assert.equal((await post({ ...firing, observedAt: new Date(at + 120_000).toISOString() })).status, 502)
  assert.equal(sent.length, 1)
  const stale = { version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 60_000).toISOString() }
  assert.equal((await post(stale)).status, 409)
  assert.equal(sent.length, 1, 'the in-memory watermark prevents stale recovery while its write retries')
  await chmod(directory, 0o700)
  assert.equal((await post(stale)).status, 409)
  assert.equal(sent.length, 1)
})

test('malformed receipt state fails closed instead of erasing dedupe state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-invalid-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  await writeFile(stateFile, '{"version":1,"alerts":[]}\n')
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => { sent.push(true); return Promise.resolve(new Response('ok', { status: 200 })) })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = event => realFetch(env.OPS_INTERNAL_ALERT_SINK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const firing = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: '2026-11-30T15:00:00.000Z', value: 1 }
  assert.equal((await post(firing)).status, 502)
  assert.equal((await post(firing)).status, 502)
  assert.equal(sent.length, 0, 'invalid durable state cannot bypass incident dedupe')
})

test('a later POST flushes every pending accepted receipt once storage recovers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-flush-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await chmod(directory, 0o700).catch(() => {}); await rm(directory, { recursive: true, force: true }) })
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch, sent = []
  t.mock.method(globalThis, 'fetch', () => { sent.push(true); return Promise.resolve(new Response('ok', { status: 200 })) })
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = event => realFetch(env.OPS_INTERNAL_ALERT_SINK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  const firingA = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: '2026-11-30T16:00:00.000Z', value: 1 }
  const firingB = { version: 1, id: 'requests-elevated', state: 'firing', observedAt: '2026-11-30T16:01:00.000Z', value: 2 }
  assert.equal((await post(firingA)).status, 204)
  await chmod(directory, 0o500)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: '2026-11-30T16:02:00.000Z' })).status, 502)
  assert.equal((await post(firingB)).status, 502)
  assert.equal(sent.length, 3)
  await chmod(directory, 0o700)
  assert.equal((await post(firingB)).status, 204)
  assert.equal(sent.length, 3, 'the retry is deduplicated while flushing pending receipts')
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(state.alerts['database-unavailable'].active, false)
  assert.equal(state.alerts['requests-elevated'].active, true)
})

test('receipt output exposes only validated incident fields', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ops-alert-forwarder-schema-'))
  const stateFile = join(directory, 'state.json')
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  await writeFile(stateFile, JSON.stringify({ version: 1, alerts: { 'database-unavailable': { active: false,
    resolvedHistory: [{ incidentId: 'not valid!', incidentSince: '2026-11-30T17:00:00.000Z', resolvedAt: '2026-11-30T17:01:00.000Z', extra: 'drop-me' }] } } }))
  const env = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', input => String(input) === webhook ? Promise.resolve(new Response('ok', { status: 200 })) : realFetch(input))
  const server = await configureOpsAlertForwarder(env)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const receipt = await (await realFetch(env.OPS_INTERNAL_ALERT_SINK)).json()
  assert.deepEqual(receipt.resolvedAlerts['database-unavailable'], [{ incidentSince: '2026-11-30T17:00:00.000Z', resolvedAt: '2026-11-30T17:01:00.000Z' }])
})
