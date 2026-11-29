// Opt-in, finite G11 acceptance on the existing compiled MVP service. The
// TestAccountPool owns real identities, sessions and lease fencing throughout.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool } from 'pg'
import { decode, encode, DESKTOP_RPC_VERSION } from '../../lib/desktop-rpc/wire.ts'
import { readCompiledBuild } from '../start-app.mjs'
import { loadEnvironment, assertDeploymentIdentity } from '../test-accounts/environment.mjs'
import { acquireTestAccounts, auditEvidence } from '../test-accounts/session.mjs'
import { assertMvpEnvironment, MVP_SERVICES } from '../../tests/mvp/isolated-env.mjs'

const profile = process.env.MIKKA_API_CAPACITY_PROFILE ?? 'smoke'
const operations = ['workspace', 'search', 'detail', 'detail', 'save']
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null
const distribution = values => ({ n: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maxMs: values.length ? values.reduce((a, b) => Math.max(a, b)) : null })
const safeCode = error => {
  const assertion = error?.name === 'AssertionError' ? String(error.message).split('\n', 1)[0] : ''
  if (/^[A-Z_]{3,70}$/.test(assertion)) return assertion
  return typeof error?.code === 'string' && /^[A-Z_]{3,70}$/.test(error.code) ? error.code : 'REQUEST_FAILED'
}

async function runCapacity(signal) {
  if (process.env.MIKKA_API_CAPACITY !== '1') throw Object.assign(new Error('Explicit capacity opt-in required'), { code: 'CAPACITY_EXPLICIT_OPT_IN_REQUIRED' })
  const t = { signal }
  assertMvpEnvironment()
  assert.ok(['smoke', 'steps'].includes(profile), 'CAPACITY_PROFILE_INVALID')
  const environment = await loadEnvironment()
  const build = await readCompiledBuild(process.cwd(), { expectedRevision: environment.deploymentSha })
  assert.equal(build.target, 'production', 'CAPACITY_REQUIRES_COMPILED_PRODUCTION_TARGET')
  await assertDeploymentIdentity(environment)
  const runId = `capacity-${randomUUID()}`
  const directory = resolve('.cache/e2e/g11', `${profile}-${runId}`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const requestsFile = resolve(directory, 'requests.jsonl')
  const resourceFile = resolve(directory, 'resources.jsonl')
  const requestLog = createWriteStream(requestsFile, { flags: 'wx', mode: 0o600 })
  const resourceLog = createWriteStream(resourceFile, { flags: 'wx', mode: 0o600 })
  let logFailure = false
  const logFailed = () => { logFailure = true; if (phaseState) phaseState.stop = true }
  requestLog.on('error', logFailed)
  resourceLog.on('error', logFailed)
  const pool = new Pool({ connectionString: process.env.E2E_DATABASE_URL, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 15_000, application_name: 'g11-acceptance' })
  const report = { version: 1, source: environment.deploymentSha, profile, runId, startedAt: new Date().toISOString(),
    buildTarget: build.target, cpuCount: availableParallelism(), databaseTopology: 'one isolated PostgreSQL 17 server, existing separate application/workspace pools',
    scope: 'ordinary compiled API only; same-Medium generator overhead included; no production capacity extrapolation',
    population: 'all scheduled capacity calls, including failures; authentication/setup and permission probes separately recorded',
    diagnosticBoundary: 'request-create to headers/body-complete are observed client boundaries; body completion may include the post-header lease check and backpressure, not lease-free service time',
    percentiles: 'empirical nearest-rank with sample count, not a long-term SLO estimate',
    limits: { ordinaryReadP95Ms: 200, ordinaryWriteP95Ms: 500, ordinaryTenantOfferedRps: 2 },
    permissionChecks: [], phases: [], violations: [], resourcesRetained: true, passed: false }
  const attempts = [], context = new AsyncLocalStorage(), wires = new WeakMap()
  let scope, timer, sampling, currentPhase = 'prepare', activeHttp = 0, peakHttp = 0, activeWire = 0, peakWire = 0, failure, phaseState
  let tenants, loadStarted = false, requestBoundReached = false, workloadAttempts = 0, appIdentity
  const violate = code => { if (!report.violations.includes(code)) report.violations.push(code) }
  const requestSignal = milliseconds => AbortSignal.any([t.signal, AbortSignal.timeout(milliseconds), ...(context.getStore()?.admission ? [context.getStore().admission.signal] : [])])
  t.signal.addEventListener('abort', () => { if (phaseState) phaseState.stop = true }, { once: true })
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
  subscribe('undici:request:headers', ({ request, response }) => {
    const a = wires.get(request)
    if (a) { a.httpStatus = response.statusCode; a.headersAt = performance.now() }
  })
  subscribe('undici:client:sendHeaders', ({ request }) => {
    const a = wires.get(request)
    if (!a) return
    a.sentAt = performance.now()
    activeWire++; peakWire = Math.max(peakWire, activeWire)
    clearTimeout(a.admissionTimer)
  })
  const wireFinished = (request, endKind) => {
    const a = wires.get(request)
    if (!a || a.httpFinished !== undefined) return
    a.httpFinished = performance.now(); a.endKind = endKind; activeHttp--
    if (a.sentAt !== undefined) activeWire--
  }
  subscribe('undici:request:trailers', ({ request }) => wireFinished(request, 'body-complete'))
  subscribe('undici:request:error', ({ request }) => wireFinished(request, 'transport-error'))
  async function resources() {
    const rows = await pool.query(`SELECT state,wait_event_type,count(*)::int AS connections FROM pg_stat_activity
      WHERE datname=current_database() GROUP BY state,wait_event_type ORDER BY state,wait_event_type`)
    const db = (await pool.query('SELECT numbackends,deadlocks,conflicts,temp_bytes FROM pg_stat_database WHERE datname=current_database()')).rows[0]
    let app = null
    const pid = process.env.MIKKA_API_CAPACITY_APP_PID
    assert.ok(profile !== 'steps' || (pid && /^\d+$/.test(pid) && Number(pid) > 1 && Number(pid) !== process.pid), 'APP_RESOURCE_PID_REQUIRED')
    if (pid && /^\d+$/.test(pid)) {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      const rawStat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const stat = rawStat.slice(rawStat.lastIndexOf(')') + 2).split(' ')
      app = { rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]), cpuTicks: Number(stat[11]) + Number(stat[12]) }
      assert.ok(Number.isFinite(app.rssKiB) && app.rssKiB > 0 && Number.isFinite(app.cpuTicks) && app.cpuTicks >= 0, 'APP_RESOURCE_OBSERVATION_INVALID')
      if (!appIdentity) {
        const command = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
        assert.ok(command.some(arg => arg === 'scripts/start-app.mjs' || arg === resolve('scripts/start-app.mjs')), 'APP_RESOURCE_PID_NOT_COMPILED_ENTRY')
        assert.equal(await realpath(`/proc/${pid}/cwd`), await realpath(process.cwd()), 'APP_RESOURCE_PID_FOREIGN_ROOT')
        assert.equal(Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]), process.getuid(), 'APP_RESOURCE_PID_FOREIGN_OWNER')
        appIdentity = { pid: Number(pid), startTimeTicks: stat[19] }
        report.appIdentity = appIdentity
      }
      assert.equal(stat[19], appIdentity.startTimeTicks, 'APP_RESOURCE_PID_REUSED')
    }
    resourceLog.write(JSON.stringify({ at: new Date().toISOString(), phase: currentPhase, activeCreatedRequests: activeHttp, activeWireRequests: activeWire, app,
      generator: { rssBytes: process.memoryUsage().rss, cpuMicros: process.cpuUsage() }, database: db, connections: rows.rows }) + '\n')
  }
  async function rpc(account, action, ...args) {
    t.signal.throwIfAborted()
    const response = await account.request('/api/rpc', { method: 'POST', signal: requestSignal(15_000),
      headers: { 'content-type': 'application/json', 'x-mikka-rpc': '1' },
      body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action, args: encode(args) }) })
    assert.equal(response.status, 200, 'RPC_HTTP_STATUS')
    const envelope = await response.json()
    assert.equal(envelope.ok, true, 'RPC_ENVELOPE_FAILED')
    assert.equal(envelope.version, DESKTOP_RPC_VERSION, 'RPC_VERSION_MISMATCH')
    return decode(envelope.result)
  }
  async function json(account, path, expected = 200) {
    t.signal.throwIfAborted()
    const response = await account.request(path, { signal: requestSignal(15_000) })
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
  async function measured(tenant, slot, index, scheduledAt, admissionDeadline) {
    const attempt = { sequence: attempts.length + 1, phase: currentPhase, tenant: tenant.label, slot: slot % tenant.issues.length, iteration: index, op: operations[index % operations.length],
      started: performance.now(), scheduledAt, httpRequests: 0, success: false }
    attempts.push(attempt)
    try {
      t.signal.throwIfAborted()
      if (admissionDeadline !== undefined) {
        attempt.admission = new AbortController()
        const remaining = admissionDeadline - performance.now()
        if (remaining <= 0) {
          attempt.admissionExpired = true
          throw new Error('GENERATOR_ADMISSION_WINDOW_MISSED')
        }
        attempt.admissionTimer = setTimeout(() => { attempt.admissionExpired = true; attempt.admission.abort() }, remaining)
      }
      if (currentPhase !== 'ordinary-recovery' && (requestBoundReached || ++workloadAttempts > 200_000)) {
        requestBoundReached = true
        attempt.error = 'CAPACITY_REQUEST_BOUND_REACHED'
        if (phaseState) phaseState.stop = true
      } else await context.run(attempt, async () => {
        await operation(tenant, slot, index); attempt.success = true
      })
    } catch (error) { attempt.error = t.signal.aborted ? 'CAPACITY_CANCELLED' : attempt.admissionExpired ? 'GENERATOR_ADMISSION_WINDOW_MISSED' : safeCode(error) }
    finally { clearTimeout(attempt.admissionTimer) }
    const ended = performance.now()
    if (attempt.httpRequests !== 1 || attempt.httpFinished === undefined) { attempt.success = false; attempt.error ??= 'HTTP_BOUNDARY_INCOMPLETE' }
    if (admissionDeadline !== undefined && attempt.sentAt >= admissionDeadline) { attempt.success = false; attempt.error = 'GENERATOR_WIRE_START_LATE' }
    if (attempt.success && (attempt.sentAt === undefined || attempt.headersAt === undefined || attempt.endKind !== 'body-complete')) { attempt.success = false; attempt.error = 'HTTP_BOUNDARY_INCOMPLETE' }
    const record = { sequence: attempt.sequence, phase: attempt.phase, tenant: attempt.tenant, slot: attempt.slot, iteration: attempt.iteration, op: attempt.op, success: attempt.success, error: attempt.error,
      httpStatus: attempt.httpStatus ?? null, httpRequests: attempt.httpRequests, totalMs: ended - attempt.started,
      wireStarted: attempt.sentAt !== undefined, endKind: attempt.endKind ?? null,
      scheduleDelayMs: attempt.started - scheduledAt,
      wireStartDelayMs: attempt.sentAt === undefined ? null : attempt.sentAt - scheduledAt,
      wireTtfbMs: attempt.sentAt === undefined || attempt.headersAt === undefined ? null : attempt.headersAt - attempt.sentAt,
      requestCreateToHeadersMs: attempt.headersAt === undefined ? null : attempt.headersAt - attempt.httpStarted,
      requestCreateToEndMs: attempt.httpFinished === undefined ? null : attempt.httpFinished - attempt.httpStarted,
      requestCreateToBodyCompleteMs: attempt.endKind !== 'body-complete' ? null : attempt.httpFinished - attempt.httpStarted,
      headersToBodyCompleteMs: attempt.headersAt === undefined || attempt.endKind !== 'body-complete' ? null : attempt.httpFinished - attempt.headersAt,
      beforeRequestCreateMs: attempt.httpStarted === undefined ? null : attempt.httpStarted - attempt.started,
      afterBodyCompleteMs: attempt.httpFinished === undefined ? null : ended - attempt.httpFinished }
    Object.assign(attempt, record)
    requestLog.write(JSON.stringify(record) + '\n')
    return record
  }
  async function phase(name, tenants, concurrency, seconds) {
    currentPhase = name; peakHttp = 0; peakWire = 0
    const begin = performance.now(), deadline = begin + seconds * 1000, offset = attempts.length
    const state = { stop: t.signal.aborted || (name !== 'ordinary-recovery' && report.violations.length > 0) }; phaseState = state
    let scheduledB = 0
    const jobs = Array.from({ length: concurrency }, (_, slot) => (async () => {
      for (let index = slot % 5; performance.now() < deadline && !state.stop; index++) {
        const result = await measured(tenants[0], slot, index, performance.now())
        if (!result.success || logFailure) state.stop = true
      }
    })())
    jobs.push((async () => {
      const pending = new Set()
      try {
        let writeIndex = 0
        for (let i = 0; begin + i * 500 < deadline && !state.stop; i++) {
          const due = begin + i * 500
          if (due > performance.now()) await delay(due - performance.now(), undefined, { signal: t.signal })
          if (state.stop) break
          if (performance.now() >= Math.min(deadline, due + 500)) {
            state.stop = true; violate(`${name}:ordinary_schedule_window_missed`); break
          }
          scheduledB++
          // A writing slot advances on writes, not on all five operations.
          // All 20 rows participate before a write revisits the first row.
          const slot = (operations[i % 5] === 'save' ? writeIndex++ : i) % tenants[1].issues.length
          const work = measured(tenants[1], slot, i, due, Math.min(deadline, due + 500)).then(result => { if (!result.success || logFailure) state.stop = true })
            .catch(() => { state.stop = true; violate(`${name}:ordinary_executor_failed`) }).finally(() => pending.delete(work))
          pending.add(work)
          if (pending.size >= 20) { state.stop = true; violate(`${name}:ordinary_generator_backlog`) }
        }
      } finally {
        await Promise.allSettled(pending)
      }
    })())
    const settled = await Promise.allSettled(jobs)
    if (settled.some(result => result.status === 'rejected')) { state.stop = true; violate(`${name}:executor_failed`) }
    if (sampling) await sampling
    const records = attempts.slice(offset), elapsed = performance.now() - begin
    const ordinary = records.filter(record => record.tenant === 'B')
    const summary = { name, concurrencyA: concurrency, targetDurationMs: seconds * 1000, durationMs: elapsed, scheduledB,
      ordinary: { planned: seconds * 2, started: ordinary.length, wireStarted: ordinary.filter(r => r.wireStarted).length,
        bodyCompleted: ordinary.filter(r => r.endKind === 'body-complete').length, settled: ordinary.length,
        cancelledBeforeStart: seconds * 2 - scheduledB, cancelledAfterStart: ordinary.filter(r => ['GENERATOR_ADMISSION_WINDOW_MISSED', 'GENERATOR_WIRE_START_LATE', 'CAPACITY_CANCELLED'].includes(r.error)).length },
      peakCreatedRequests: peakHttp, peakWireRequests: peakWire, attempts: records.length,
      failed: records.filter(r => !r.success).length, stoppedEarly: state.stop, groups: [], passed: true }
    for (const tenant of ['A', 'B']) for (const op of ['workspace', 'search', 'detail', 'save']) {
      const selected = records.filter(r => r.tenant === tenant && r.op === op)
      const successes = selected.filter(r => r.success)
      const allHttp = distribution(selected.map(r => r.requestCreateToBodyCompleteMs).filter(n => typeof n === 'number'))
      const successfulHttp = distribution(successes.map(r => r.requestCreateToBodyCompleteMs))
      summary.groups.push({ tenant, op, attempted: selected.length, succeeded: successes.length, failures: selected.length - successes.length,
        completedRps: selected.length / (elapsed / 1000), successfulRps: successes.length / (elapsed / 1000), diagnosticBodyCompleteAll: allHttp, diagnosticBodyCompleteSuccessOnly: successfulHttp,
        diagnosticTtfbAll: distribution(selected.map(r => r.requestCreateToHeadersMs).filter(n => typeof n === 'number')),
        diagnosticTtfbSuccessOnly: distribution(successes.map(r => r.requestCreateToHeadersMs)),
        wireTtfbAll: distribution(selected.map(r => r.wireTtfbMs).filter(n => typeof n === 'number')),
        transportEndAll: distribution(selected.map(r => r.requestCreateToEndMs).filter(n => typeof n === 'number')),
        guardedAll: distribution(selected.map(r => r.totalMs)), guardedSuccessOnly: distribution(successes.map(r => r.totalMs)),
        beforeRequestCreate: distribution(selected.map(r => r.beforeRequestCreateMs).filter(n => n !== null)), scheduling: distribution(selected.map(r => r.scheduleDelayMs)),
        wireScheduling: distribution(selected.map(r => r.wireStartDelayMs).filter(n => typeof n === 'number')) })
      const budget = op === 'save' ? 500 : 200
      if (allHttp.n && (allHttp.p95Ms > budget || successfulHttp.p95Ms > budget)) violate(`${name}:${tenant}:${op}:p95_budget`)
    }
    if (summary.failed) violate(`${name}:request_failed`)
    if (scheduledB !== seconds * 2) violate(`${name}:ordinary_offered_rate_incomplete`)
    if (logFailure) violate(`${name}:evidence_write_failed`)
    summary.passed = !state.stop && !report.violations.some(code => code.startsWith(`${name}:`))
    report.phases.push(summary)
    console.log(`G11_PHASE ${JSON.stringify({ name, attempts: summary.attempts, failed: summary.failed, passed: summary.passed, peakCreatedRequests: peakHttp, peakWireRequests: peakWire, durationMs: elapsed })}`)
    phaseState = undefined
    return summary.passed
  }
  try {
    scope = await acquireTestAccounts({ environment, database: pool, runId, workerId: 'ordinary-api-capacity', requestId: randomUUID(), ttlMs: 300_000 })
    tenants = [await setupTenant('A', scope.owner, profile === 'smoke' ? 2 : 100), await setupTenant('B', scope.peer, profile === 'smoke' ? 2 : 20)]
    assert.notEqual(tenants[0].workspace, tenants[1].workspace, 'TENANTS_MUST_BE_DISJOINT')
    report.dataset = { tasksA: tenants[0].issues.length, tasksB: tenants[1].issues.length, bodyBytesApprox: 1000, writeSlotsShareRows: false }
    await permissions('before', tenants)
    const anonymous = await fetch(`${environment.origin}/mikka/api/workspace`, { redirect: 'error', signal: requestSignal(15_000) })
    assert.equal(anonymous.status, 401, 'ANONYMOUS_WORKSPACE_NOT_REFUSED'); await anonymous.body?.cancel()
    report.permissionChecks.push({ phase: 'before', kind: 'anonymous-workspace', status: 401 })
    await resources()
    timer = setInterval(() => { if (!sampling) sampling = resources().catch(() => {
      violate(`${currentPhase}:resource_observation_failed`)
      if (phaseState) phaseState.stop = true
    }).finally(() => { sampling = undefined }) }, 5000)
    timer.unref()
    loadStarted = true
    if (profile === 'smoke') await phase('smoke', tenants, 1, 5)
    else {
      let canAdvance = await phase('warmup', tenants, 3, 30)
      if (canAdvance && !report.violations.length) canAdvance = await phase('ordinary-baseline', tenants, 0, 60)
      for (const concurrency of [10, 50, 100]) {
        if (!canAdvance || report.violations.length || t.signal.aborted) break
        canAdvance = await phase(`step-${concurrency}`, tenants, concurrency, 60)
        try { await permissions(`after-${concurrency}`, tenants) }
        catch (error) { failure ??= error; violate(`after-${concurrency}:permission_failed`); canAdvance = false }
      }
      if (canAdvance && !report.violations.length) await phase('sustained-100', tenants, 100, 120)
    }
    report.passed = true
  } catch (error) { failure = error; report.failure = safeCode(error) }
  finally {
    // A red phase stops escalation, never the checks needed to explain its
    // effect. Every phase joined all in-flight work before this recovery.
    if (tenants?.length === 2) {
      if (loadStarted && profile === 'steps' && !t.signal.aborted) {
        try { await phase('ordinary-recovery', tenants, 0, 60) }
        catch (error) { failure ??= error; violate('ordinary-recovery:failed') }
      }
      try { await permissions('after', tenants) }
      catch (error) { failure ??= error; violate('after:permission_failed') }
      try {
        for (const tenant of tenants) {
          const stored = await pool.query('SELECT id,revision FROM issues WHERE "userId"=$1 AND "workspaceId"=$2 AND id=ANY($3::uuid[])', [tenant.account.userId, tenant.workspace, tenant.issues.map(i => i.id)])
          assert.equal(stored.rowCount, tenant.issues.length, 'FINAL_TASK_COUNT_MISMATCH')
          assert.ok(stored.rows.every(row => tenant.issues.some(i => i.id === row.id && i.revision === row.revision)), 'PERSISTENCE_OR_UNKNOWN_WRITE_MISMATCH')
        }
        report.finalPersistence = 'exact-acknowledged-revisions'
      } catch (error) { failure ??= error; violate('after:persistence_failed') }
    }
    try {
      const external = await fetch(`${MVP_SERVICES}/observations`, { signal: requestSignal(5000) })
      assert.equal(external.status, 200, 'FAKE_OBSERVATIONS_UNAVAILABLE')
      const observed = await external.json()
      assert.equal(observed.observations.length, 0, 'ORDINARY_API_TRIGGERED_PROVIDER_CALL')
      assert.equal(observed.errors.length, 0, 'FAKE_EXTERNAL_SERVICE_FAILED')
      report.fakeProviderCalls = 0
    } catch (error) { failure ??= error; violate('after:provider_observation_failed') }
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
    if (failure) report.failure ??= safeCode(failure)
    report.passed = report.passed && !failure && !logFailure && report.violations.length === 0
    const summaryFile = resolve(directory, 'summary.json')
    report.scenarioSha256 = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex')
    await writeFile(summaryFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    await auditEvidence([requestsFile, resourceFile, summaryFile], { environment })
    console.log(`G11_RESULT ${JSON.stringify({ profile, source: report.source, passed: report.passed, totalAttempts: report.totalAttempts, directory })}`)
  }
  if (failure) throw Object.assign(new Error(report.failure, { cause: failure }), { code: report.failure })
  assert.equal(report.passed, true, 'CAPACITY_RECEIPT_INCOMPLETE')
}

const cancelled = new AbortController()
const cancel = () => cancelled.abort()
process.once('SIGINT', cancel)
process.once('SIGTERM', cancel)
try { await runCapacity(AbortSignal.any([cancelled.signal, AbortSignal.timeout(900_000)])) }
catch (error) { console.error(`G11_CLI_FAILED ${safeCode(error)}`); process.exitCode = 1 }
finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel) }
