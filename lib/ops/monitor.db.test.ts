import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { connect as connectTcp, createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { context, propagation, trace, SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { dbUrl } from '../../tests/support/workspace-admin-db'
import { collectOperationalSignals } from './monitor'
import { MAX_WAKE_ATTEMPTS } from '../coordinator/wake-recovery'
import { repairDrillFaults } from '../../scripts/ops/drill-state.mjs'
import { CLEANUP_DUE_SQL } from '../subscription-acquire-expiry'
import { databaseSignals } from '../../scripts/ops/monitor.mjs'
import { configureOpsAlertForwarder } from '../../cloudflare/api/ops-alert-forwarder.mjs'

test('failed database probes retain closed diagnostics for real PostgreSQL errors without changing recovery', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), suffix = randomUUID().replaceAll('-', '')
  const schema = `ops_diagnostics_${suffix}`, role = `ops_reader_${suffix}`, application = `ops_probe_${suffix}`, rolePassword = randomUUID()
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, application_name: application, max: 1 })
  const exporter = new InMemorySpanExporter(), provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const logged: unknown[][] = []
  t.mock.method(console, 'error', (...values: unknown[]) => { logged.push(values) })
  t.after(async () => {
    trace.disable(); context.disable(); propagation.disable(); await provider.shutdown()
    await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
    await admin.query(`DROP ROLE IF EXISTS "${role}"`); await admin.end()
  })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  const inspect = async (work: () => Promise<unknown>, expected: { stage: string; code: string }) => {
    logged.length = 0; exporter.reset()
    const span = trace.getTracer('ops-diagnostics-test').startSpan('cron:ops-monitor')
    try { await context.with(trace.setSpan(context.active(), span), work) } finally { span.end() }
    assert.deepEqual(logged, [['[ops] database probe failed', expected]])
    const [record] = exporter.getFinishedSpans()
    assert.equal(record.status.code, SpanStatusCode.ERROR)
    assert.equal(record.attributes['mikka.ops.database_stage'], expected.stage)
    assert.equal(record.attributes['mikka.ops.database_code'], expected.code)
    assert.deepEqual(Object.keys(record.attributes).sort(), ['mikka.ops.database_code', 'mikka.ops.database_stage'])
    const evidence = JSON.stringify({ logged, attributes: record.attributes })
    for (const privateValue of [schema, role, rolePassword, application, 'SELECT', 'hidden_delivered_at', dbUrl!]) assert.ok(!evidence.includes(privateValue))
  }
  const healthy = async () => {
    const result = await collectOperationalSignals(pool)
    assert.equal(result.databaseAvailable, true); assert.equal(result.persisted, true)
    assert.equal(pool.waitingCount, 0); assert.equal(pool.idleCount, pool.totalCount)
    assert.equal((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout, '0')
  }
  await healthy()
  await t.test('missing column records 42703, persists failure, and recovers after the schema is repaired', async () => {
    await pool.query('ALTER TABLE coordinator_events RENAME COLUMN "deliveredAt" TO hidden_delivered_at')
    try {
      await inspect(async () => {
        const failed = await collectOperationalSignals(pool)
        assert.equal(failed.databaseAvailable, false); assert.equal(failed.persisted, true)
        assert.deepEqual(failed.alerts.map((alert: { id: string }) => alert.id), ['database-unavailable'])
        const stored = (await pool.query('SELECT signals FROM ops_monitor_observations ORDER BY "observedAt" DESC,id DESC LIMIT 1')).rows[0].signals
        assert.deepEqual(stored, { databaseAvailable: 0 })
      }, { stage: 'query', code: '42703' })
    } finally { await pool.query('ALTER TABLE coordinator_events RENAME COLUMN hidden_delivered_at TO "deliveredAt"') }
    await healthy()
  })
  await t.test('an actual non-superuser permission denial records 42501 without disclosing the relation', async () => {
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${rolePassword}'`)
    await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`)
    const url = new URL(dbUrl!); url.username = role; url.password = rolePassword
    const denied = new Pool({ connectionString: url.href, options: `-c search_path=${schema}`, max: 1 })
    try {
      await inspect(async () => { assert.deepEqual(await databaseSignals(denied), { databaseAvailable: 0 }) }, { stage: 'query', code: '42501' })
      assert.equal(denied.waitingCount, 0); assert.equal(denied.idleCount, denied.totalCount)
      assert.equal((await denied.query('SELECT 1 AS value')).rows[0].value, 1)
    } finally { await denied.end() }
  })
  await t.test('cancelling only the observed fixture backend records 57014 and releases its transaction', async () => {
    const blocker = await admin.connect()
    await blocker.query('BEGIN'); await blocker.query(`LOCK TABLE "${schema}".coordinator_events IN ACCESS EXCLUSIVE MODE`)
    try {
      await inspect(async () => {
        const pending = databaseSignals(pool)
        let pid: number | undefined
        for (let attempt = 0; attempt < 100 && !pid; attempt++) {
          const rows = (await admin.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
            AND application_name=$1 AND state='active' AND wait_event_type='Lock'`, [application])).rows
          assert.ok(rows.length <= 1)
          pid = rows[0]?.pid
          if (!pid) await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.ok(pid, 'the owned database probe must actually be waiting on the fixture lock')
        assert.equal((await admin.query('SELECT pg_cancel_backend($1) AS cancelled', [pid])).rows[0].cancelled, true)
        assert.deepEqual(await pending, { databaseAvailable: 0 })
      }, { stage: 'query', code: '57014' })
    } finally { await blocker.query('ROLLBACK'); blocker.release() }
    await healthy()
  })
  await t.test('an actual refused loopback connection records its code and still rejects', async () => {
    const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); assert.ok(address && typeof address !== 'string')
    await new Promise<void>(resolve => server.close(() => resolve()))
    const url = new URL(dbUrl!); url.port = String(address.port)
    const unavailable = new Pool({ connectionString: url.href, max: 1, connectionTimeoutMillis: 500 })
    try {
      await inspect(async () => { await assert.rejects(databaseSignals(unavailable), { code: 'ECONNREFUSED' }) }, { stage: 'connect', code: 'ECONNREFUSED' })
      assert.equal(unavailable.totalCount, 0); assert.equal(unavailable.waitingCount, 0)
    } finally { await unavailable.end() }
  })
})

test('overdue secret cleanup follows ordinary worker ownership and connection references with a five-minute grace', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_cleanup_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema}`, max: 5 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs', 'byos_enrollment_sources', 'byos_enrollment_transfers'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  const at = new Date()
  const count = async (expected: number, workerCount = expected) => {
    const signals = await databaseSignals(pool, at)
    assert.equal(signals.databaseAvailable, 1)
    assert.equal(signals.overdueSecretCleanup, expected)
    assert.equal((await pool.query(CLEANUP_DUE_SQL)).rowCount, workerCount)
  }
  const artifact = async (owner: string, workspace = 'fixture', minutes = 10, publishedMinutes: number | null = null) => {
    const connection = randomUUID(), name = `orphan-${randomUUID()}`
    await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state) VALUES($1,$2,$3,'codex','disconnected')`, [connection, owner, workspace])
    await pool.query(`INSERT INTO byos_secret_artifacts(name,"connectionId","ownerId","workspaceId",provider,kind,"notBefore","publishedAt")
      VALUES($1,$2,$3,$4,'codex','oauth',$5,$6)`, [name, connection, owner, workspace, new Date(at.getTime() - minutes * 60_000), publishedMinutes === null ? null : new Date(at.getTime() - publishedMinutes * 60_000)])
    return { connection, name }
  }
  await count(0)
  await artifact('deleting')
  const job = randomUUID()
  await pool.query(`INSERT INTO account_deletion_jobs(id,"subjectUserId","subjectEmailHash",stage,plan)
    VALUES($1,'deleting',$2,'external_pending',$3)`, [job, 'a'.repeat(64), JSON.stringify({ solo: ['solo-workspace'] })])
  await count(0)
  const ordinary = await artifact('ordinary')
  await count(1)
  await artifact('other-owner', 'SOLO-WORKSPACE')
  await count(1)
  const otherConnection = randomUUID()
  await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,"secretName","secretDigest") VALUES($1,'other','fixture','codex','disconnected',$2,$3)`, [otherConnection, ordinary.name, 'a'.repeat(64)])
  await count(1)
  await pool.query(`UPDATE byos_connections SET "stagedSecretName"=$2,"stagedDigest"=$3 WHERE id=$1`, [ordinary.connection, ordinary.name, 'a'.repeat(64)])
  await count(0)
  await pool.query(`UPDATE byos_connections SET "stagedSecretName"=NULL,"stagedDigest"=NULL WHERE id=$1`, [ordinary.connection])
  await artifact('recent', 'fixture', 2)
  await artifact('future', 'fixture', -10)
  await count(1, 2)
  await artifact('published-overdue', 'fixture', -10, 10)
  await artifact('published-recent', 'fixture', -10, 2)
  await count(2, 4)
  await pool.query(`UPDATE account_deletion_jobs SET stage='completed' WHERE id=$1`, [job])
  await count(4, 6)
  await pool.query(`UPDATE account_deletion_jobs SET stage='cancelled' WHERE id=$1`, [job])
  await count(4, 6)
  await pool.query(`UPDATE byos_secret_artifacts SET "deletedAt"=$1`, [at])
  await count(0)
})

test('open account deletions older than 24 hours alert and resolve without exposing job data', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_deletion_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public` })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  const server = createServer((_request, response) => { response.writeHead(204); response.end() })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const sink = `http://127.0.0.1:${address.port}/alerts`
  const now = new Date(), privateMarker = `private-${randomUUID()}`
  assert.equal((await collectOperationalSignals(pool, { now: new Date(now.getTime() - 2), sink })).signals.overdueAccountDeletion, 0)
  for (const [stage, hours] of [['external_pending', 25], ['requested', 26], ['storage_pending', 27], ['completed', 30], ['cancelled', 30], ['external_pending', 24], ['external_pending', 1]] as const)
    await pool.query(`INSERT INTO account_deletion_jobs(id,"subjectUserId","subjectEmailHash",stage,"requestedAt") VALUES($1,$2,repeat('0',64),$3,$4::timestamptz-$5*interval '1 hour')`, [randomUUID(), privateMarker, stage, now, hours])
  const fired = await collectOperationalSignals(pool, { now: new Date(now.getTime() - 1), sink })
  assert.equal(fired.signals.overdueAccountDeletion, 3)
  assert.deepEqual(fired.transitions.map(event => [event.id, event.state]), [['overdueAccountDeletion', 'firing']])
  assert.ok(!JSON.stringify(fired).includes(privateMarker))
  await pool.query(`UPDATE account_deletion_jobs SET stage='completed' WHERE "requestedAt"<$1::timestamptz-interval '24 hours'`, [now])
  const recovered = await collectOperationalSignals(pool, { now, sink })
  assert.equal(recovered.signals.overdueAccountDeletion, 0)
  assert.deepEqual(recovered.transitions.map(event => [event.id, event.state]), [['overdueAccountDeletion', 'resolved']])
})

test('minute collector persists real SQL signals without a sink and keeps delivery retries separate from incident deduplication', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 5 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  let result = await collectOperationalSignals(pool)
  assert.equal(result.notificationStatus, 'not_configured'); assert.equal(result.persisted, true); assert.equal(result.signals.databaseAvailable, 1)
  await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,"createdAt") VALUES(gen_random_uuid(),'ops-fixture','user_message',gen_random_uuid()::text,'{}',now()-interval '10 minutes')`)
  let refuse = true, delivered = 0
  const server = createServer((request, response) => {
    if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"version":1,"activeAlerts":[]}\n'); return }
    delivered++; response.writeHead(refuse ? 503 : 204); response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const sink = `http://127.0.0.1:${address.port}/alerts`
  result = await collectOperationalSignals(pool, { sink })
  assert.equal(result.notificationStatus, 'failed'); assert.equal(result.signals.staleWake, 1)
  assert.deepEqual(result.transitions.map(event => event.state), ['firing'])
  result = await collectOperationalSignals(pool, { sink })
  assert.equal(result.notificationStatus, 'failed'); assert.equal(result.transitions.length, 0)
  refuse = false; result = await collectOperationalSignals(pool, { sink })
  assert.equal(result.notificationStatus, 'delivered')
  const before = delivered
  await collectOperationalSignals(pool, { sink }); assert.equal(delivered, before)
  // The aggregate statement fails while its observation table and loopback sink remain available.
  await pool.query('ALTER TABLE coordinator_events RENAME COLUMN "deliveredAt" TO hidden_delivered_at')
  result = await collectOperationalSignals(pool, { sink })
  assert.deepEqual(result.transitions.map(event => [event.id, event.state]), [['database-unavailable', 'firing']])
  assert.equal(delivered, before + 1, 'no recovery notification for the unobserved stale wake')
  await pool.query('ALTER TABLE coordinator_events RENAME COLUMN hidden_delivered_at TO "deliveredAt"')
  await pool.query('UPDATE coordinator_events SET "deliveredAt"=now()')
  result = await collectOperationalSignals(pool, { sink })
  assert.deepEqual(result.transitions.map(event => [event.id, event.state]).sort(), [['database-unavailable', 'resolved'], ['staleWake', 'resolved']])
  assert.equal(result.notificationStatus, 'delivered')
  assert.equal((await pool.query('SELECT count(*)::int n FROM ops_monitor_observations')).rows[0].n, 7)
})

test('an exhausted wake is its own terminal signal and no longer holds staleWake firing', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_exhausted_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 5 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,"createdAt","wakeAttempts","wakeLastError") VALUES
    (gen_random_uuid(),'ops-fixture','run_finished',gen_random_uuid()::text,'{}',now()-interval '10 minutes',$1,'wake_exhausted')`, [MAX_WAKE_ATTEMPTS])
  const exhausted = await collectOperationalSignals(pool)
  assert.equal(exhausted.signals.staleWake, 0); assert.equal(exhausted.signals.exhaustedWake, 1)
  assert.deepEqual(exhausted.alerts, [])
  await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,"createdAt","wakeAttempts") VALUES
    (gen_random_uuid(),'ops-fixture','run_finished',gen_random_uuid()::text,'{}',now()-interval '10 minutes',$1)`, [MAX_WAKE_ATTEMPTS - 1])
  const stale = await collectOperationalSignals(pool)
  assert.equal(stale.signals.staleWake, 1); assert.equal(stale.signals.exhaustedWake, 1)
  assert.deepEqual(stale.alerts.map((alert: { id: string }) => alert.id), ['staleWake'])
})

test('fault matrix preserves failed SLO history while live wake, lease, uncertainty and cleanup signals recover', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_matrix_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 5 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  const at = new Date(), privateMarker = `private-${randomUUID()}`, run = randomUUID(), failedRun = randomUUID(), connection = randomUUID()
  await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,tier,"createdAt") VALUES
    (gen_random_uuid(),$1,'user_message',gen_random_uuid()::text,'{}',NULL,$2::timestamptz-interval '10 minutes'),
    (gen_random_uuid(),$1,'user_message',gen_random_uuid()::text,'{}','background',$2::timestamptz-interval '10 minutes')`, [privateMarker, at])
  await pool.query(`INSERT INTO agent_runs(id,"userId","agentId",status,"createdAt","startedAt","leaseExpiresAt","finishedAt") VALUES
    ($1,$3,gen_random_uuid(),'running',$4::timestamptz-interval '8 minutes',NULL,$4::timestamptz-interval '5 minutes',NULL),
    ($2,$3,gen_random_uuid(),'failed',$4::timestamptz-interval '8 minutes',NULL,$4::timestamptz-interval '5 minutes',$4::timestamptz-interval '7 minutes'),
    ($5,$3,gen_random_uuid(),'succeeded',$4::timestamptz-interval '8 minutes',$4::timestamptz-interval '8 minutes'+interval '1 second',NULL,$4::timestamptz-interval '7 minutes')`, [run, failedRun, privateMarker, at, randomUUID()])
  const effectIds: string[] = []
  for (const status of ['uncertain', 'executing', 'reserved']) {
    const id = randomUUID(); if (status !== 'reserved') effectIds.push(id)
    await pool.query(`INSERT INTO operation_ledger("operationId","ownerId","workspaceId",binding,"idempotencyKey",status,"attemptToken","updatedAt")
      VALUES($5,$1,'fixture','{}',gen_random_uuid()::text,$2,$3,$4::timestamptz-interval '10 minutes')`, [privateMarker, status, status === 'reserved' ? null : randomUUID(), at, id])
  }
  const liveSecret = `${privateMarker}-live`
  await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,"secretName","secretDigest","providerSubject")
    VALUES($1,$2,'fixture','codex','connected',$3,$4,$2)`, [connection, privateMarker, liveSecret, 'a'.repeat(64)])
  for (const [name, notBefore, deleted] of [[`${privateMarker}-orphan`, -600_000, false], [liveSecret, -600_000, false], [`${privateMarker}-future`, 3_600_000, false], [`${privateMarker}-deleted`, -600_000, true]] as const)
    await pool.query(`INSERT INTO byos_secret_artifacts(name,"connectionId","ownerId","workspaceId",provider,kind,"notBefore","deletedAt")
      VALUES($1,$2,$3,'fixture','codex','access',$4,$5)`, [name, connection, privateMarker, new Date(at.getTime() + notBefore), deleted ? at : null])
  for (const [status, decision, finished] of [['pending', 'execute', false], ['succeeded', 'execute', true], ['failed', 'execute', false], ['skipped', 'skip', false]] as const)
    await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,next_retry_at,finished_at)
      VALUES(gen_random_uuid(),gen_random_uuid(),1,$4::timestamptz-interval '8 minutes','{}',$1,$2,gen_random_uuid(),$4,CASE WHEN $3::boolean THEN $4::timestamptz-interval '7 minutes' END)`, [status, decision, finished, at])
  const received: string[] = []
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"version":1,"activeAlerts":[]}\n'); return }
    let body = ''; for await (const chunk of request) body += chunk
    received.push(body); response.writeHead(204); response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const sink = `http://127.0.0.1:${address.port}/internal-alerts`
  const fired = await collectOperationalSignals(pool, { sink, now: at })
  assert.deepEqual(fired.signals, { databaseAvailable: 1, staleWake: 1, exhaustedWake: 0, expiredRunLease: 1, uncertainEffect: 1, staleEffect: 1, overdueAccountDeletion: 0, overdueSecretCleanup: 1, dueTotal: 3, dueSuccessful: 1, dispatchTotal: 3, dispatchStarted: 1 })
  assert.equal(fired.notificationStatus, 'delivered'); assert.equal(received.length, 7)
  await collectOperationalSignals(pool, { sink, now: new Date(at.getTime() + 1) }); assert.equal(received.length, 7)

  // These rows represent injected effects which never called a provider; no real
  // unknown operation can be cleared without authoritative no-effect evidence.
  await repairDrillFaults(pool, { ownerId: privateMarker, runId: run, effectIds })
  await pool.query('UPDATE byos_secret_artifacts SET "deletedAt"=$1 WHERE name=$2', [at, `${privateMarker}-orphan`])
  const repaired = await collectOperationalSignals(pool, { sink, now: new Date(at.getTime() + 2) })
  assert.deepEqual(repaired.alerts.map((alert: { id: string }) => alert.id), ['due-on-time', 'dispatch-start'])
  assert.deepEqual(repaired.transitions.filter(event => event.state === 'resolved').map(event => event.id).sort(), ['expiredRunLease', 'overdueSecretCleanup', 'staleEffect', 'staleWake', 'uncertainEffect'].sort())
  assert.equal(repaired.signals.dispatchTotal, 3); assert.equal(repaired.signals.dispatchStarted, 1)
  assert.equal(repaired.signals.dueTotal, 3); assert.equal(repaired.signals.dueSuccessful, 1)
  assert.equal((await pool.query('SELECT "startedAt" FROM agent_runs WHERE id=$1', [failedRun])).rows[0].startedAt, null)
  const stopped = (await pool.query('SELECT status,"startedAt" FROM agent_runs WHERE id=$1', [run])).rows[0]
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.startedAt, null)
  assert.equal((await pool.query("SELECT count(*)::int n FROM schedule_occurrences WHERE status='failed'")).rows[0].n, 1)
  // Read a later window explicitly; do not rewrite old failed rows to fabricate
  // recovery. This is deterministic window testing, not a wall-clock SLA claim.
  const emptyWindow = new Date(at.getTime() + 20 * 60_000)
  const afterWindow = await collectOperationalSignals(pool, { sink, now: emptyWindow })
  assert.deepEqual(afterWindow.alerts, [])
  assert.deepEqual(afterWindow.transitions, [], 'an empty denominator cannot resolve either incident')
  assert.equal(received.length, 12, 'only the five observed recoveries have been delivered')

  // Only new on-time work makes the two ratios observable and healthy again.
  await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,next_retry_at,finished_at)
    VALUES(gen_random_uuid(),gen_random_uuid(),1,$1,'{}','succeeded','execute',gen_random_uuid(),$1,$1)`, [emptyWindow])
  await pool.query(`INSERT INTO agent_runs(id,"userId","agentId",status,"createdAt","startedAt","finishedAt")
    VALUES(gen_random_uuid(),$1,gen_random_uuid(),'succeeded',$2,$2,$2)`, [privateMarker, emptyWindow])
  const observed = await collectOperationalSignals(pool, { sink, now: new Date(emptyWindow.getTime() + 3 * 60_000) })
  assert.deepEqual(observed.transitions.map(event => [event.id, event.state]), [['due-on-time', 'resolved'], ['dispatch-start', 'resolved']])
  assert.equal(received.length, 14)
  assert.ok(!JSON.stringify([fired, repaired, afterWindow, observed, received]).includes(privateMarker))
})

test('database and monitor persistence failures still reach the independent sink', { skip: !dbUrl }, async t => {
  const received: Array<{ id?: string; state?: string }> = []
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"version":1,"activeAlerts":[]}\n'); return }
    let body = ''; for await (const chunk of request) body += chunk
    received.push(JSON.parse(body)); response.writeHead(204); response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const sink = `http://127.0.0.1:${address.port}/alerts`

  const refused = new Pool({ connectionString: 'postgres://e2e:e2e@127.0.0.1:1/mikka_e2e', max: 1, connectionTimeoutMillis: 300 })
  t.after(() => refused.end().catch(() => {}))
  const down = await collectOperationalSignals(refused, { sink })
  assert.equal(down.databaseAvailable, false); assert.equal(down.persisted, false); assert.equal(down.notificationStatus, 'delivered')
  assert.deepEqual(received.map(event => [event.id, event.state]), [['database-unavailable', 'firing']])

  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_faultdomain_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 5, connectionTimeoutMillis: 500 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,"createdAt") VALUES
    (gen_random_uuid(),'ops-fixture','run_finished',gen_random_uuid()::text,'{}',now()-interval '10 minutes')`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  await pool.query(`CREATE FUNCTION block_ops_monitor_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'ops persistence fixture failure'; END $$`)
  await pool.query('CREATE TRIGGER block_ops_monitor_insert BEFORE INSERT ON ops_monitor_observations FOR EACH ROW EXECUTE FUNCTION block_ops_monitor_insert()')
  const failedPersistence = await collectOperationalSignals(pool, { sink })
  assert.equal(failedPersistence.databaseAvailable, true); assert.equal(failedPersistence.persisted, false); assert.equal(failedPersistence.notificationStatus, 'delivered')
  assert.ok(received.some(event => event.id === 'staleWake' && event.state === 'firing'))
  await pool.query('DROP TRIGGER block_ops_monitor_insert ON ops_monitor_observations')

  const blocker = await pool.connect()
  await blocker.query("SELECT pg_advisory_lock(hashtextextended('mikka-ops-monitor',0))")
  const started = Date.now()
  const locked = await collectOperationalSignals(pool, { sink })
  assert.equal(locked.databaseAvailable, true); assert.equal(locked.persisted, false); assert.equal(locked.notificationStatus, 'delivered')
  assert.ok(Date.now() - started < 8_000, 'the state lock wait is bounded')
  assert.equal(pool.waitingCount, 0)
  await blocker.query("SELECT pg_advisory_unlock(hashtextextended('mikka-ops-monitor',0))")
  blocker.release()
  const recovered = await collectOperationalSignals(pool, { sink })
  assert.equal(recovered.persisted, true); assert.equal(recovered.databaseAvailable, true)
})

test('a database-down firing receipt resolves exactly once after PostgreSQL recovery and suppresses duplicate recovery', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_recovery_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const target = new URL(dbUrl!)
  const sockets = new Set<Socket>()
  let proxy: TcpServer | undefined
  const startProxy = async (port = 0) => {
    const server = createTcpServer(socket => {
      const upstream = connectTcp(Number(target.port || 5432), target.hostname)
      sockets.add(socket); sockets.add(upstream)
      const closeBoth = () => { socket.destroy(); upstream.destroy() }
      socket.on('data', chunk => { if (!upstream.destroyed) upstream.write(chunk) })
      upstream.on('data', chunk => { if (!socket.destroyed) socket.write(chunk) })
      socket.on('error', closeBoth); upstream.on('error', closeBoth)
      socket.on('close', () => { sockets.delete(socket); sockets.delete(upstream); closeBoth() })
      upstream.on('close', () => { sockets.delete(socket); sockets.delete(upstream); closeBoth() })
    })
    server.listen(port, '127.0.0.1'); await once(server, 'listening')
    return server
  }
  const stopProxy = async () => {
    const current = proxy; proxy = undefined
    for (const socket of sockets) socket.destroy()
    if (current?.listening) await new Promise<void>(resolve => current.close(() => resolve()))
  }
  proxy = await startProxy()
  const proxyAddress = proxy.address(); assert.ok(proxyAddress && typeof proxyAddress !== 'string')
  const proxyPort = proxyAddress.port
  const proxied = new URL(dbUrl!); proxied.hostname = '127.0.0.1'; proxied.port = String(proxyPort)
  const pools: Pool[] = []
  const newPool = () => {
    const created = new Pool({ connectionString: proxied.href, options: `-c search_path=${schema},public`, max: 2, connectionTimeoutMillis: 300 })
    created.on('error', () => {}); pools.push(created)
    return created
  }
  let pool = newPool()
  t.after(async () => {
    await stopProxy(); await Promise.all(pools.map(item => item.end().catch(() => {})))
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {}); await admin.end()
  })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))

  const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/RECOVERY_FIXTURE'
  const outbound: Array<{ text?: string }> = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === webhook) {
      outbound.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch)
  const stateFile = `/tmp/ops-alert-forwarder-recovery-${process.pid}-${randomUUID()}.json`
  const env: Record<string, string> = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: stateFile }
  const forwarder = await configureOpsAlertForwarder(env)
  assert.ok(forwarder)
  t.after(() => new Promise<void>(resolve => forwarder.close(() => resolve())))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.ok(sink)

  const at = Date.parse('2026-11-30T15:00:00Z')
  const healthy = await collectOperationalSignals(pool, { sink, now: new Date(at) })
  assert.equal(healthy.databaseAvailable, true); assert.equal(healthy.persisted, true)
  assert.equal(outbound.length, 0)

  await pool.end()
  await stopProxy()
  pool = newPool()
  const down = await collectOperationalSignals(pool, { sink, now: new Date(at + 15 * 60_000) })
  assert.equal(down.databaseAvailable, false); assert.equal(down.persisted, false); assert.equal(down.notificationStatus, 'delivered')
  assert.equal(outbound.length, 1); assert.match(outbound[0].text ?? '', /FIRING.*database-unavailable/)
  assert.deepEqual((await (await realFetch(sink)).json()).activeAlerts, ['database-unavailable'])

  await pool.end()
  proxy = await startProxy(proxyPort)
  pool = newPool()
  const recovered = await collectOperationalSignals(pool, { sink, now: new Date(at + 30 * 60_000) })
  assert.equal(recovered.databaseAvailable, true); assert.equal(recovered.persisted, true); assert.equal(recovered.notificationStatus, 'delivered')
  assert.deepEqual(recovered.transitions.map(event => [event.id, event.state]), [['database-unavailable', 'resolved']])
  assert.equal(outbound.length, 2); assert.match(outbound[1].text ?? '', /RESOLVED.*database-unavailable/)
  assert.deepEqual((await (await realFetch(sink)).json()).activeAlerts, [])

  await collectOperationalSignals(pool, { sink, now: new Date(at + 45 * 60_000) })
  assert.equal(outbound.length, 2, 'the next healthy collection must not duplicate the recovery')
  const duplicate = await realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 46 * 60_000).toISOString() }) })
  assert.equal(duplicate.status, 204)
  assert.equal(outbound.length, 2, 'the receiver must suppress duplicate resolved events')
})

test('a persisted database firing without delivery metadata still resolves from the independent active receipt', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_legacy_receipt_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))

  const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/LEGACY_RECEIPT_FIXTURE'
  const outbound: Array<{ text?: string }> = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === webhook) {
      outbound.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch)
  const env: Record<string, string> = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: `/tmp/ops-alert-forwarder-legacy-${process.pid}-${randomUUID()}.json` }
  const forwarder = await configureOpsAlertForwarder(env)
  assert.ok(forwarder)
  t.after(() => new Promise<void>(resolve => forwarder.close(() => resolve())))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.ok(sink)
  const at = Date.parse('2026-11-30T16:00:00Z')
  const firing = { version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 }
  assert.equal((await realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(firing) })).status, 204)
  assert.equal(outbound.length, 1)
  await pool.query('INSERT INTO ops_monitor_observations(id,"observedAt",signals,alerts,transitions,state,"notificationStatus") VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), new Date(at), '{}', '[]', '[]', JSON.stringify({ 'database-unavailable': { active: true, lastRecordedAt: at } }), 'delivered'])

  const recovered = await collectOperationalSignals(pool, { sink, now: new Date(at + 15 * 60_000) })
  assert.equal(recovered.persisted, true)
  assert.deepEqual(recovered.transitions.map(event => [event.id, event.state]), [['database-unavailable', 'resolved']])
  assert.equal(outbound.length, 2)
  assert.match(outbound[1].text ?? '', /RESOLVED.*database-unavailable/)
  assert.deepEqual((await (await realFetch(sink)).json()).activeAlerts, [])
})

test('receipt reconciliation never contacts a sink rejected by the internal destination policy', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_sink_policy_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))
  let calls = 0
  t.mock.method(globalThis, 'fetch', () => { calls++; return Promise.resolve(new Response('{}', { status: 200 })) })
  await assert.rejects(collectOperationalSignals(pool, { sink: 'http://192.0.2.1/alerts' }), { message: 'opsInternalSinkRequired' })
  assert.equal(calls, 0)
})

test('an upgraded monitor recovery is accepted when the receiver has no pre-upgrade incident entry', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_upgrade_receipt_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))

  const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/UPGRADE_RECEIPT_FIXTURE'
  const outbound: Array<{ text?: string }> = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === webhook) {
      outbound.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch)
  const env: Record<string, string> = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: `/tmp/ops-alert-forwarder-upgrade-monitor-${process.pid}-${randomUUID()}.json` }
  const forwarder = await configureOpsAlertForwarder(env)
  assert.ok(forwarder)
  t.after(() => new Promise<void>(resolve => forwarder.close(() => resolve())))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.ok(sink)
  const at = Date.parse('2026-11-30T16:30:00Z')
  await pool.query('INSERT INTO ops_monitor_observations(id,"observedAt",signals,alerts,transitions,state,"notificationStatus") VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), new Date(at), '{}', '[]', '[]', JSON.stringify({ 'database-unavailable': { active: true, lastRecordedAt: at, notifiedActive: true } }), 'delivered'])

  const recovered = await collectOperationalSignals(pool, { sink, now: new Date(at + 15 * 60_000) })
  assert.equal(recovered.persisted, true)
  assert.deepEqual(recovered.transitions.map(event => [event.id, event.state]), [['database-unavailable', 'resolved']])
  assert.equal(outbound.length, 1)
  assert.match(outbound[0].text ?? '', /RESOLVED.*database-unavailable/)
  await collectOperationalSignals(pool, { sink, now: new Date(at + 30 * 60_000) })
  assert.equal(outbound.length, 1, 'the recorded upgrade recovery remains idempotent')
})

test('an inactive recovery receipt backfills the missed durable transition without another provider delivery', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_receipt_audit_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))

  const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/RECEIPT_AUDIT_FIXTURE'
  const outbound: Array<{ text?: string }> = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === webhook) {
      outbound.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch)
  const env: Record<string, string> = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: `/tmp/ops-alert-forwarder-audit-${process.pid}-${randomUUID()}.json` }
  const forwarder = await configureOpsAlertForwarder(env)
  assert.ok(forwarder)
  t.after(() => new Promise<void>(resolve => forwarder.close(() => resolve())))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.ok(sink)
  const at = Date.parse('2026-11-30T17:00:00Z')
  const post = (event: unknown) => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 })).status, 204)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 15 * 60_000).toISOString() })).status, 204)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at + 20 * 60_000).toISOString(), value: 1 })).status, 204)
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 25 * 60_000).toISOString() })).status, 204)
  assert.equal(outbound.length, 4)
  await pool.query('INSERT INTO ops_monitor_observations(id,"observedAt",signals,alerts,transitions,state,"notificationStatus") VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), new Date(at - 60_000), '{}', '[]', '[]', JSON.stringify({ 'database-unavailable': { active: false, lastRecordedAt: at - 60_000, notifiedActive: false } }), 'delivered'])

  const recovered = await collectOperationalSignals(pool, { sink, now: new Date(at + 30 * 60_000) })
  assert.equal(recovered.persisted, true)
  assert.deepEqual(recovered.transitions.map(event => [event.id, event.state, event.observedAt]), [
    ['database-unavailable', 'resolved', new Date(at + 15 * 60_000).toISOString()],
    ['database-unavailable', 'resolved', new Date(at + 25 * 60_000).toISOString()],
  ])
  assert.equal(outbound.length, 4, 'rebuilding missed durable transitions must not resend recovery')
  const next = await collectOperationalSignals(pool, { sink, now: new Date(at + 45 * 60_000) })
  assert.deepEqual(next.transitions, [])
  assert.equal(outbound.length, 4)
})

test('an active receipt retry does not persist a second recovery transition for the same incident', { skip: !dbUrl }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), schema = `ops_receipt_retry_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() })
  for (const table of ['coordinator_events', 'agent_runs', 'operation_ledger', 'byos_secret_artifacts', 'byos_connections', 'schedule_occurrences', 'account_deletion_jobs'])
    await pool.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`)
  await pool.query(await readFile(new URL('../../drizzle/20261031050736_ops_monitor_observations.sql', import.meta.url), 'utf8'))

  const webhook = 'https://hooks.slack.com/services/T00000000/B00000000/RECEIPT_RETRY_FIXTURE'
  const outbound: Array<{ text?: string }> = [], realFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === webhook) {
      outbound.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    return realFetch(input, init)
  }) as typeof fetch)
  const env: Record<string, string> = { OPS_ALERT_SLACK_WEBHOOK_URL: webhook, OPS_ALERT_FORWARDER_STATE_FILE: `/tmp/ops-alert-forwarder-retry-${process.pid}-${randomUUID()}.json` }
  const forwarder = await configureOpsAlertForwarder(env)
  assert.ok(forwarder)
  t.after(() => new Promise<void>(resolve => forwarder.close(() => resolve())))
  const sink = env.OPS_INTERNAL_ALERT_SINK
  assert.ok(sink)
  const at = Date.parse('2026-11-30T18:00:00Z')
  const post = (event: unknown) => realFetch(sink, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) })
  assert.equal((await post({ version: 1, id: 'database-unavailable', state: 'firing', observedAt: new Date(at).toISOString(), value: 1 })).status, 204)
  assert.equal(outbound.length, 1)
  await pool.query('INSERT INTO ops_monitor_observations(id,"observedAt",signals,alerts,transitions,state,"notificationStatus") VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), new Date(at + 15 * 60_000), '{}', '[]', JSON.stringify([{ id: 'database-unavailable', state: 'resolved', observedAt: new Date(at + 15 * 60_000).toISOString() }]),
      JSON.stringify({ 'database-unavailable': { active: false, lastRecordedAt: at + 15 * 60_000, notifiedActive: true } }), 'delivered'])

  const retry = await collectOperationalSignals(pool, { sink, now: new Date(at + 30 * 60_000) })
  assert.equal(retry.persisted, true)
  assert.deepEqual(retry.transitions, [], 'the incident already has its durable recovery transition')
  assert.equal(outbound.length, 2, 'delivery may retry, but it is suppressed after the receiver accepts one recovery')
  assert.match(outbound[1].text ?? '', /RESOLVED/)
})
