// Opt-in, finite G11 acceptance on the existing compiled MVP service. The
// TestAccountPool owns real identities, sessions and lease fencing throughout.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Pool } from 'pg'
import { decode, encode, DESKTOP_RPC_VERSION } from '../lib/desktop-rpc/wire.ts'
import { readCompiledBuild } from '../scripts/start-app.mjs'
import { loadEnvironment, assertDeploymentIdentity } from '../scripts/test-accounts/environment.mjs'
import { acquireTestAccounts, auditEvidence } from '../scripts/test-accounts/session.mjs'
import { assertMvpEnvironment, MVP_SERVICES } from './mvp/isolated-env.mjs'

const enabled = process.env.MIKKA_API_CAPACITY === '1'
const profile = process.env.MIKKA_API_CAPACITY_PROFILE ?? 'smoke'
const operations = ['workspace', 'search', 'detail', 'detail', 'save']
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null
const distribution = values => ({ n: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maxMs: values.length ? values.reduce((a, b) => Math.max(a, b)) : null })
const safeCode = error => typeof error?.code === 'string' && /^[A-Z_]{3,70}$/.test(error.code) ? error.code
  : error?.name === 'AssertionError' ? 'ASSERTION_FAILED' : 'REQUEST_FAILED'

test('compiled ordinary APIs retain tenant isolation under finite capacity steps', { skip: !enabled, timeout: 900_000 }, async () => {
  assertMvpEnvironment()
  assert.ok(['smoke', 'steps'].includes(profile), 'CAPACITY_PROFILE_INVALID')
  const environment = await loadEnvironment()
  const build = await readCompiledBuild(process.cwd(), { expectedRevision: environment.deploymentSha })
  assert.equal(build.target, 'production', 'CAPACITY_REQUIRES_COMPILED_PRODUCTION_TARGET')
  await assertDeploymentIdentity(environment)
  const runId = `capacity-${randomUUID()}`
  const directory = resolve('.cache/g11', `${profile}-${runId}`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const requestsFile = resolve(directory, 'requests.jsonl')
  const resourceFile = resolve(directory, 'resources.jsonl')
  const requestLog = createWriteStream(requestsFile, { flags: 'wx', mode: 0o600 })
  const resourceLog = createWriteStream(resourceFile, { flags: 'wx', mode: 0o600 })
  let logFailure = false
  requestLog.on('error', () => { logFailure = true })
  resourceLog.on('error', () => { logFailure = true })
  const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 15_000, application_name: 'g11-acceptance' })
  const report = { version: 1, source: environment.deploymentSha, profile, runId, startedAt: new Date().toISOString(),
    buildTarget: build.target, cpuCount: availableParallelism(), databaseTopology: 'one isolated PostgreSQL 17 server, existing separate application/workspace pools',
    scope: 'ordinary compiled API only; same-Medium generator overhead included; no production capacity extrapolation',
    population: 'all scheduled capacity calls, including failures; authentication/setup and permission probes separately recorded',
    percentiles: 'empirical nearest-rank with sample count, not a long-term SLO estimate',
    limits: { ordinaryReadP95Ms: 200, ordinaryWriteP95Ms: 500, ordinaryTenantOfferedRps: 2 },
    permissionChecks: [], phases: [], violations: [], resourcesRetained: true, passed: false }
  const attempts = [], context = new AsyncLocalStorage(), wires = new WeakMap()
  let scope, timer, sampling, currentPhase = 'prepare', activeHttp = 0, peakHttp = 0, failure
  const subscriptions = []
  const subscribe = (name, callback) => { const c = channel(name); c.subscribe(callback); subscriptions.push(() => c.unsubscribe(callback)) }
  subscribe('undici:request:create', ({ request }) => {
    const attempt = context.getStore()
    if (!attempt || String(request.origin) !== environment.origin) return
    attempt.httpRequests++
    attempt.httpStarted = performance.now()
    activeHttp++; peakHttp = Math.max(peakHttp, activeHttp)
    wires.set(request, attempt)
  })
  subscribe('undici:request:headers', ({ request, response }) => { const a = wires.get(request); if (a) a.httpStatus = response.statusCode })
  const wireFinished = ({ request }) => {
    const a = wires.get(request)
    if (!a || a.httpFinished !== undefined) return
    a.httpFinished = performance.now(); activeHttp--
  }
  subscribe('undici:request:trailers', wireFinished)
  subscribe('undici:request:error', wireFinished)
  async function resources() {
    const rows = await pool.query(`SELECT state,wait_event_type,count(*)::int AS connections FROM pg_stat_activity
      WHERE datname=current_database() GROUP BY state,wait_event_type ORDER BY state,wait_event_type`)
    const db = (await pool.query('SELECT numbackends,deadlocks,conflicts,temp_bytes FROM pg_stat_database WHERE datname=current_database()')).rows[0]
    let app = null
    const pid = process.env.MIKKA_API_CAPACITY_APP_PID
    if (pid && /^\d+$/.test(pid)) {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      const rawStat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const stat = rawStat.slice(rawStat.lastIndexOf(')') + 2).split(' ')
      app = { rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]), cpuTicks: Number(stat[11]) + Number(stat[12]) }
    }
    resourceLog.write(JSON.stringify({ at: new Date().toISOString(), phase: currentPhase, activeHttp, app,
      generator: { rssBytes: process.memoryUsage().rss, cpuMicros: process.cpuUsage() }, database: db, connections: rows.rows }) + '\n')
  }
  async function rpc(account, action, ...args) {
    const response = await account.request('/api/rpc', { method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', 'x-mikka-rpc': '1' },
      body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action, args: encode(args) }) })
    assert.equal(response.status, 200, 'RPC_HTTP_STATUS')
    const envelope = await response.json()
    assert.equal(envelope.ok, true, 'RPC_ENVELOPE_FAILED')
    assert.equal(envelope.version, DESKTOP_RPC_VERSION, 'RPC_VERSION_MISMATCH')
    return decode(envelope.result)
  }
  async function json(account, path, expected = 200) {
    const response = await account.request(path, { signal: AbortSignal.timeout(15_000) })
    assert.equal(response.status, expected, 'REST_HTTP_STATUS')
    return response.json()
  }
  async function setupTenant(label, account, count) {
    const workspace = (await json(account, '/api/workspace')).workspace.id
    const tenant = { label, account, workspace, issues: [] }
    for (let i = 0; i < count; i++) {
      const result = await rpc(account, 'issues.saveIssue', { workspaceId: workspace, title: `${runId}-${label}-${i}`, status: 'todo', priority: 'normal',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synthetic API capacity fixture. '.repeat(32) }] }] } })
      assert.ok(result?.issue?.id && !result.error, 'SEED_REAL_RPC_FAILED')
      tenant.issues.push(result.issue)
    }
    const stored = await pool.query('SELECT count(*)::int AS n FROM issues WHERE "userId"=$1 AND "workspaceId"=$2 AND id=ANY($3::uuid[])', [account.userId, workspace, tenant.issues.map(i => i.id)])
    assert.equal(stored.rows[0].n, count, 'SEED_TENANT_PERSISTENCE_FAILED')
    return tenant
  }
  async function permissions(label, tenants) {
    for (const [own, foreign] of [[tenants[0], tenants[1]], [tenants[1], tenants[0]]]) {
      const ownIssue = own.issues[0], foreignIssue = foreign.issues[0]
      assert.equal((await rpc(own.account, 'issues.getIssue', ownIssue.id)).issue?.id, ownIssue.id, 'OWN_DETAIL_FAILED')
      assert.equal((await rpc(own.account, 'issues.getIssue', foreignIssue.id)).error, 'issueNotFound', 'CROSS_TENANT_DETAIL_NOT_REFUSED')
      const before = (await pool.query('SELECT title,status,priority,revision,"workspaceId" FROM issues WHERE id=$1', [foreignIssue.id])).rows[0]
      const denied = await rpc(own.account, 'issues.saveIssue', { id: foreignIssue.id, revision: before.revision, workspaceId: foreign.workspace,
        title: 'Synthetic forbidden change', content: foreignIssue.content, status: 'todo', priority: 'high' })
      assert.equal(denied.error, 'issueNotFound', 'CROSS_TENANT_WRITE_NOT_REFUSED')
      const after = (await pool.query('SELECT title,status,priority,revision,"workspaceId" FROM issues WHERE id=$1', [foreignIssue.id])).rows[0]
      assert.ok(JSON.stringify(before) === JSON.stringify(after), 'DENIED_WRITE_CHANGED_DATABASE')
      const search = await json(own.account, `/api/issues/search?q=${encodeURIComponent(runId)}&workspaceId=${own.workspace}`)
      assert.ok(search.items.length > 0 && search.items.every(item => own.issues.some(issue => issue.id === item.id)), 'SEARCH_TENANT_ISOLATION_FAILED')
      for (const type of ['bot', 'thread', 'pr', 'file']) {
        const permitted = await json(own.account, `/api/mentions?type=${type}&workspaceId=${own.workspace}`)
        assert.equal(permitted.type, type, 'MENTIONS_OWN_TYPE_FAILED')
        assert.ok(Array.isArray(permitted.items), 'MENTIONS_OWN_ITEMS_FAILED')
        if (type === 'bot') assert.ok(permitted.items.length > 0, 'MENTIONS_OWN_BOT_MISSING')
        const forbidden = await json(own.account, `/api/mentions?type=${type}&workspaceId=${foreign.workspace}`, 403)
        assert.equal(forbidden.error, 'searchAccessDenied', 'MENTIONS_FOREIGN_CONTRACT_FAILED')
        report.permissionChecks.push({ phase: label, tenant: own.label, kind: `mentions-${type}`, ownStatus: 200, foreignStatus: 403, foreignError: 'searchAccessDenied', ownItems: permitted.items.length })
      }
      report.permissionChecks.push({ phase: label, tenant: own.label, kind: 'task-read-write-search', deniedError: 'issueNotFound', databaseUnchanged: true })
    }
  }
  async function operation(tenant, slot, index) {
    const op = operations[index % operations.length], issue = tenant.issues[slot % tenant.issues.length]
    if (op === 'workspace') assert.equal((await json(tenant.account, `/api/workspace?workspace=${tenant.workspace}`)).workspace.id, tenant.workspace, 'WORKSPACE_IDENTITY_FAILED')
    if (op === 'search') {
      const result = await json(tenant.account, `/api/issues/search?q=${encodeURIComponent(runId)}&workspaceId=${tenant.workspace}&limit=20`)
      assert.ok(result.items.length > 0 && result.items.every(item => tenant.issues.some(own => own.id === item.id)), 'SEARCH_SCOPE_FAILED')
    }
    if (op === 'detail') assert.equal((await rpc(tenant.account, 'issues.getIssue', issue.id)).issue?.id, issue.id, 'DETAIL_SCOPE_FAILED')
    if (op === 'save') {
      const result = await rpc(tenant.account, 'issues.saveIssue', { id: issue.id, revision: issue.revision, workspaceId: tenant.workspace,
        title: `${runId}-${tenant.label}-${slot}-${index}`, content: issue.content, status: 'todo', priority: 'normal' })
      assert.ok(result?.issue?.id === issue.id && !result.error, 'SAVE_FAILED')
      assert.equal(result.issue.revision, issue.revision + 1, 'SAVE_REVISION_FAILED')
      tenant.issues[slot % tenant.issues.length] = result.issue
    }
  }
  async function measured(tenant, slot, index, scheduledAt) {
    const attempt = { sequence: attempts.length + 1, phase: currentPhase, tenant: tenant.label, op: operations[index % operations.length],
      started: performance.now(), scheduledAt, httpRequests: 0, success: false }
    attempts.push(attempt)
    assert.ok(attempt.sequence <= 200_000, 'CAPACITY_REQUEST_BOUND_REACHED')
    await context.run(attempt, async () => {
      try { await operation(tenant, slot, index); attempt.success = true } catch (error) { attempt.error = safeCode(error) }
    })
    const ended = performance.now()
    if (attempt.httpRequests !== 1 || attempt.httpFinished === undefined) { attempt.success = false; attempt.error ??= 'HTTP_BOUNDARY_INCOMPLETE' }
    const record = { sequence: attempt.sequence, phase: attempt.phase, tenant: attempt.tenant, op: attempt.op, success: attempt.success, error: attempt.error,
      httpStatus: attempt.httpStatus ?? null, httpRequests: attempt.httpRequests, totalMs: ended - attempt.started,
      scheduleDelayMs: attempt.started - scheduledAt, httpMs: attempt.httpFinished === undefined ? null : attempt.httpFinished - attempt.httpStarted,
      beforeHttpMs: attempt.httpStarted === undefined ? null : attempt.httpStarted - attempt.started,
      afterHttpMs: attempt.httpFinished === undefined ? null : ended - attempt.httpFinished }
    Object.assign(attempt, record)
    requestLog.write(JSON.stringify(record) + '\n')
    return record
  }
  async function phase(name, tenants, concurrency, seconds) {
    currentPhase = name; peakHttp = 0
    const begin = performance.now(), deadline = begin + seconds * 1000, offset = attempts.length
    let failed = false, scheduledB = 0
    const jobs = Array.from({ length: concurrency }, (_, slot) => (async () => {
      for (let index = slot % 5; performance.now() < deadline && !failed; index++) {
        const result = await measured(tenants[0], slot, index, performance.now())
        if (!result.success) failed = true
      }
    })())
    jobs.push((async () => {
      const pending = new Set()
      for (let i = 0; begin + i * 500 < deadline && !failed; i++) {
        const due = begin + i * 500
        if (due > performance.now()) await delay(due - performance.now())
        if (failed) break
        scheduledB++
        const work = measured(tenants[1], i % tenants[1].issues.length, i, due).then(result => { if (!result.success) failed = true }).finally(() => pending.delete(work))
        pending.add(work)
        if (pending.size >= 20) { failed = true; report.violations.push(`${name}:ordinary_generator_backlog`) }
      }
      await Promise.all(pending)
    })())
    await Promise.all(jobs)
    const records = attempts.slice(offset), elapsed = performance.now() - begin
    const summary = { name, concurrencyA: concurrency, durationMs: elapsed, scheduledB, peakHttp, attempts: records.length,
      failed: records.filter(r => !r.success).length, groups: [] }
    for (const tenant of ['A', 'B']) for (const kind of ['read', 'write']) {
      const selected = records.filter(r => r.tenant === tenant && (r.op === 'save' ? 'write' : 'read') === kind)
      const successes = selected.filter(r => r.success)
      summary.groups.push({ tenant, kind, attempted: selected.length, succeeded: successes.length, failures: selected.length - successes.length,
        successfulRps: successes.length / (elapsed / 1000), http: distribution(successes.map(r => r.httpMs)), guarded: distribution(successes.map(r => r.totalMs)),
        beforeHttp: distribution(selected.map(r => r.beforeHttpMs).filter(n => n !== null)), scheduling: distribution(selected.map(r => r.scheduleDelayMs)) })
    }
    report.phases.push(summary)
    console.log(`G11_PHASE ${JSON.stringify({ name, attempts: summary.attempts, failed: summary.failed, peakHttp, durationMs: elapsed })}`)
    assert.equal(summary.failed, 0, 'CAPACITY_PHASE_REQUEST_FAILED')
    assert.equal(scheduledB, seconds * 2, 'ORDINARY_TENANT_OFFERED_RATE_INCOMPLETE')
  }
  try {
    scope = await acquireTestAccounts({ environment, database: pool, runId, workerId: 'ordinary-api-capacity', requestId: randomUUID(), ttlMs: 300_000 })
    const tenants = [await setupTenant('A', scope.owner, profile === 'smoke' ? 2 : 100), await setupTenant('B', scope.peer, profile === 'smoke' ? 2 : 20)]
    assert.notEqual(tenants[0].workspace, tenants[1].workspace, 'TENANTS_MUST_BE_DISJOINT')
    report.dataset = { tasksA: tenants[0].issues.length, tasksB: tenants[1].issues.length, bodyBytesApprox: 1000, writeSlotsShareRows: false }
    await permissions('before', tenants)
    const anonymous = await fetch(`${environment.origin}/mikka/api/workspace`, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
    assert.equal(anonymous.status, 401, 'ANONYMOUS_WORKSPACE_NOT_REFUSED'); await anonymous.body?.cancel()
    report.permissionChecks.push({ phase: 'before', kind: 'anonymous-workspace', status: 401 })
    await resources()
    timer = setInterval(() => { if (!sampling) sampling = resources().catch(() => { report.violations.push('RESOURCE_OBSERVATION_FAILED') }).finally(() => { sampling = undefined }) }, 5000)
    timer.unref()
    if (profile === 'smoke') await phase('smoke', tenants, 1, 5)
    else {
      await phase('warmup', tenants, 3, 30)
      await phase('ordinary-baseline', tenants, 0, 60)
      for (const concurrency of [10, 50, 100]) {
        await phase(`step-${concurrency}`, tenants, concurrency, 60)
        await permissions(`after-${concurrency}`, tenants)
      }
      await phase('sustained-100', tenants, 100, 120)
      await phase('ordinary-recovery', tenants, 0, 60)
    }
    await permissions('after', tenants)
    for (const tenant of tenants) {
      const stored = await pool.query('SELECT id,revision FROM issues WHERE "userId"=$1 AND "workspaceId"=$2 AND id=ANY($3::uuid[])', [tenant.account.userId, tenant.workspace, tenant.issues.map(i => i.id)])
      assert.equal(stored.rowCount, tenant.issues.length, 'FINAL_TASK_COUNT_MISMATCH')
      assert.ok(stored.rows.every(row => tenant.issues.some(i => i.id === row.id && i.revision === row.revision)), 'ACKNOWLEDGED_REVISION_NOT_DURABLE')
    }
    const external = await fetch(`${MVP_SERVICES}/observations`, { signal: AbortSignal.timeout(5000) })
    assert.equal(external.status, 200, 'FAKE_OBSERVATIONS_UNAVAILABLE')
    const observed = await external.json()
    assert.equal(observed.observations.length, 0, 'ORDINARY_API_TRIGGERED_PROVIDER_CALL')
    assert.equal(observed.errors.length, 0, 'FAKE_EXTERNAL_SERVICE_FAILED')
    report.fakeProviderCalls = 0
    if (profile === 'steps') for (const p of report.phases.filter(p => p.name !== 'warmup')) for (const g of p.groups) {
      if (g.tenant === 'B' && g.http.n && g.http.p95Ms > (g.kind === 'read' ? 200 : 500)) report.violations.push(`${p.name}:ordinary_${g.kind}_p95_budget`)
    }
    assert.equal(report.violations.length, 0, 'CAPACITY_ACCEPTANCE_VIOLATIONS')
    report.passed = true
  } catch (error) { failure = error; report.failure = safeCode(error) }
  finally {
    clearInterval(timer)
    if (sampling) await sampling
    try { await resources() } catch { report.violations.push('FINAL_RESOURCE_OBSERVATION_FAILED') }
    if (scope) {
      try { report.leaseFinalState = (await scope.release({ outcome: 'dirty' })).state; assert.equal(report.leaseFinalState, 'quarantined') }
      catch (error) { failure ??= error; report.violations.push('LEASE_RETENTION_FAILED') }
    }
    subscriptions.forEach(unsubscribe => unsubscribe())
    requestLog.end(); resourceLog.end()
    try { await Promise.all([finished(requestLog), finished(resourceLog)]) } catch { logFailure = true }
    await pool.end()
    report.finishedAt = new Date().toISOString(); report.totalAttempts = attempts.length; report.logFailure = logFailure
    report.passed = report.passed && !failure && !logFailure && report.violations.length === 0
    const summaryFile = resolve(directory, 'summary.json')
    report.scenarioSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex')
    await writeFile(summaryFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    await auditEvidence([requestsFile, resourceFile, summaryFile], { environment })
    console.log(`G11_RESULT ${JSON.stringify({ profile, source: report.source, passed: report.passed, totalAttempts: report.totalAttempts, directory })}`)
  }
  if (failure) throw new Error(report.failure)
  assert.equal(report.passed, true, 'CAPACITY_RECEIPT_INCOMPLETE')
})
