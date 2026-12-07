import { readFile, writeFile, rename } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import { ARTIFACT_CLEANUP_SQL } from '../../lib/subscription-cleanup-sql.mjs'

import { requestOutcomes, WINDOW_MS } from './request-outcomes.mjs'
export { requestOutcomes, WINDOW_MS } from './request-outcomes.mjs'
export const REQUEST_DEADLINE_MS = 120_000
const groupFor = route => route === '/api/auth/[...all]' ? 'login' : route === '/api/coordinator/messages' ? 'chat' : 'api'

/** Completed 4xx remain failures: this SLI measures the user's successful request, not server availability. */
export function requestSlis(lines, now = Date.now(), {
  from = now - WINDOW_MS, until = now - REQUEST_DEADLINE_MS + 1,
} = {}) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until ||
    until > now - REQUEST_DEADLINE_MS + 1) throw Error('opsIncompleteRequestWindow')
  const starts = new Map(), ends = new Map()
  for (const line of lines) {
    let entry
    try { entry = typeof line === 'string' ? JSON.parse(line) : line } catch { continue }
    if (!entry || !['api_request_started', 'api_request'].includes(entry.msg)) continue
    if (typeof entry.invocationId !== 'string' || typeof entry.route !== 'string' || !Number.isFinite(Date.parse(entry.timestamp))) continue
    if (entry.msg === 'api_request_started') starts.set(entry.invocationId, entry)
    else ends.set(entry.invocationId, entry)
  }
  const result = {}
  for (const [id, start] of starts) {
    const at = Date.parse(start.timestamp)
    // Grace for unfinished requests; overdue starts stay in the denominator.
    if (at < from || at >= until) continue
    const group = groupFor(start.route), end = ends.get(id)
    const metric = result[group] ??= { total: 0, successful: 0, timedOut: 0, rateLimited: 0, durations: [] }
    metric.total++
    if (!end || end.route !== start.route || Date.parse(end.timestamp) < at || Date.parse(end.timestamp) > now ||
      !Number.isFinite(end.durationMs) || end.durationMs < 0 || end.durationMs > REQUEST_DEADLINE_MS) metric.timedOut++
    else {
      metric.durations.push(end.durationMs)
      if (end.status >= 200 && end.status < 400) metric.successful++
      if (end.status === 429) metric.rateLimited++
    }
  }
  for (const metric of Object.values(result)) {
    metric.durations.sort((a, b) => a - b)
    metric.successRatio = metric.successful / metric.total
    metric.p95Ms = metric.durations[Math.max(0, Math.ceil(metric.durations.length * .95) - 1)] ?? null
    delete metric.durations
  }
  return result
}

/** lib/coordinator/wake-recovery.ts MAX_WAKE_ATTEMPTS: wakes at this count are
 * terminal. They are reported as exhaustedWake, never as a recoverable staleWake. */
const MAX_WAKE_ATTEMPTS = 8

// Closed diagnostics only: driver messages, SQL, parameters and identifiers stay private.
const PROBE_ERROR_CODES = new Set(['42703', '42P01', '42501', '55P03', '57014', 'ECONNREFUSED', 'opsMonitorStateConflict'])
const PROBE_STAGES = new Set(['connect', 'begin', 'configure', 'query', 'commit', 'read_state', 'persist'])
export function recordProbeFailure(error, stage) {
  const safeStage = PROBE_STAGES.has(stage) ? stage : 'unknown'
  let code = 'unknown'
  try {
    const value = error?.code
    if (PROBE_ERROR_CODES.has(value)) code = value
    else if (value === undefined) {
      let current = error?.cause
      for (let depth = 0; depth < 3 && current != null; depth++) {
        const causeCode = current?.code
        if (PROBE_ERROR_CODES.has(causeCode)) { code = causeCode; break }
        if (causeCode !== undefined) break
        current = current?.cause
      }
    }
  } catch { /* untrusted error shape */ }
  try {
    const span = trace.getActiveSpan()
    span?.setAttributes({ 'mikka.ops.database_stage': safeStage, 'mikka.ops.database_code': code })
    span?.setStatus({ code: SpanStatusCode.ERROR })
  } catch { /* telemetry cannot change probe failure or cleanup */ }
  try { console.error('[ops] database probe failed', { stage: safeStage, code }) } catch { /* preserve the probe outcome */ }
}

/** Read-only aggregate queries; bodies, provider errors, owner IDs and secret references never leave the database. */
export async function databaseSignals(pool, now = new Date()) {
  let client
  try { client = await pool.connect() } catch (error) { recordProbeFailure(error, 'connect'); throw error }
  let stage = 'begin'
  try {
    await client.query('BEGIN READ ONLY')
    stage = 'configure'
    await client.query("SET LOCAL statement_timeout = '5s'")
    stage = 'query'
    const { rows: [row] } = await client.query(`SELECT
      (SELECT count(*)::int FROM coordinator_events WHERE "deliveredAt" IS NULL AND (tier IS NULL OR tier<>'background') AND "wakeAttempts" < ${MAX_WAKE_ATTEMPTS} AND "createdAt" < $1::timestamptz-interval '5 minutes') AS "staleWake",
      (SELECT count(*)::int FROM coordinator_events WHERE "deliveredAt" IS NULL AND (tier IS NULL OR tier<>'background') AND "wakeAttempts" >= ${MAX_WAKE_ATTEMPTS}) AS "exhaustedWake",
      (SELECT count(*)::int FROM agent_runs WHERE status IN ('preparing','running','finishing') AND "leaseExpiresAt" < $1::timestamptz-interval '2 minutes') AS "expiredRunLease",
      (SELECT count(*)::int FROM operation_ledger WHERE status='uncertain') AS "uncertainEffect",
      (SELECT count(*)::int FROM operation_ledger WHERE status='executing' AND "updatedAt" < $1::timestamptz-interval '5 minutes') AS "staleEffect",
      (SELECT count(*)::int FROM account_deletion_jobs WHERE stage NOT IN ('completed','cancelled') AND "requestedAt" < $1::timestamptz-interval '24 hours') AS "overdueAccountDeletion",
      (SELECT count(*)::int ${ARTIFACT_CLEANUP_SQL}
        AND (a."publishedAt" < $1::timestamptz-interval '5 minutes' OR a."notBefore" < $1::timestamptz-interval '5 minutes')) AS "overdueSecretCleanup",
      (SELECT count(*)::int FROM schedule_occurrences WHERE due_at >= $1::timestamptz-interval '15 minutes' AND due_at <= $1::timestamptz-interval '2 minutes' AND execution_decision='execute') AS "dueTotal",
      (SELECT count(*)::int FROM schedule_occurrences WHERE due_at >= $1::timestamptz-interval '15 minutes' AND due_at <= $1::timestamptz-interval '2 minutes' AND execution_decision='execute' AND status='succeeded' AND finished_at <= due_at+interval '2 minutes') AS "dueSuccessful",
      (SELECT count(*)::int FROM agent_runs WHERE "createdAt" >= $1::timestamptz-interval '15 minutes' AND "createdAt" <= $1::timestamptz-interval '2 minutes') AS "dispatchTotal",
      (SELECT count(*)::int FROM agent_runs WHERE "createdAt" >= $1::timestamptz-interval '15 minutes' AND "createdAt" <= $1::timestamptz-interval '2 minutes' AND "startedAt" <= "createdAt"+interval '2 minutes') AS "dispatchStarted"
      `, [now])
    stage = 'commit'
    await client.query('COMMIT')
    return { databaseAvailable: 1, ...row }
  } catch (error) {
    recordProbeFailure(error, stage)
    try { await client.query('ROLLBACK') } catch { /* preserve unavailable result */ }
    return { databaseAvailable: 0 }
  } finally { client.release() }
}

const alertRecord = (id, value, action) => ({ id, value, owner: 'repository-maintainers', runbook: 'docs/operations/observability.md', action })

/** No eligible starts means no success assessment. Timed-out requests count as
 * failures and cannot supply a latency sample for a recovery notification. */
export function requestAlertAssessment(requests) {
  const assessed = [], alerts = []
  for (const [group, metric] of Object.entries(requests)) {
    if (metric.total > 0) {
      const id = group + '-request-success'
      assessed.push(id)
      if (metric.successRatio < .99) alerts.push(alertRecord(id, metric.successRatio,
        'Inspect status classes, worker and dependency health; investigate 429 and timeouts without copying request data.'))
    }
    if (Number.isFinite(metric.p95Ms)) {
      const id = group + '-request-latency'
      assessed.push(id)
      if (metric.p95Ms > 10_000) alerts.push(alertRecord(id, metric.p95Ms,
        'Check request latency and database/worker saturation; API response time does not prove stream or run completion.'))
    }
  }
  return { assessed, alerts }
}

/** Only observed metrics may resolve a previous incident. */
export function operationalAlertAssessment({ requests, database }) {
  const assessed = ['database-unavailable'], alerts = []
  const add = (id, value, action) => alerts.push(alertRecord(id, value, action))
  if (database.databaseAvailable !== 1) add('database-unavailable', 1, 'Check database connectivity and pool saturation; keep uncertain actions quarantined.')
  else {
    if (Number.isFinite(database.overdueAccountDeletion)) {
      assessed.push('overdueAccountDeletion')
      if (database.overdueAccountDeletion > 0) add('overdueAccountDeletion', database.overdueAccountDeletion, 'Inspect account deletion blockedReasons and sanitized blockerErrors; resume the existing deletion job after resolving its cleanup blocker.')
    }
    for (const key of ['staleWake', 'expiredRunLease', 'uncertainEffect', 'staleEffect', 'overdueSecretCleanup']) {
      if (!Number.isFinite(database[key])) continue
      assessed.push(key)
      if (database[key] > 0) add(key, database[key], key.includes('Effect') ? 'Reconcile provider receipt and ledger before retrying any external effect.' : 'Inspect the existing worker and durable retry/cleanup queue; resume only the original authorized work.')
    }
    for (const [total, successful, name] of [['dueTotal', 'dueSuccessful', 'due-on-time'], ['dispatchTotal', 'dispatchStarted', 'dispatch-start']]) {
      if (!(database[total] > 0) || !Number.isFinite(database[successful])) continue
      assessed.push(name)
      if (database[successful] / database[total] < .99) add(name, database[successful] / database[total], 'Inspect worker heartbeat, lease and durable queue; failed and unfinished work remain in this denominator.')
    }
  }
  const request = requestAlertAssessment(requests)
  return { assessed: [...assessed, ...request.assessed], alerts: [...alerts, ...request.alerts] }
}

export function internalSink(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw Error('opsInternalSinkRequired')
  return url
}

/** A failed delivery never advances lastSent, so retries cannot silently suppress a page. */
export async function notifyAlerts(alerts, { state = {}, assessed = /** @type {string[] | undefined} */ (undefined), sink, now = Date.now(), fetchImpl = fetch }) {
  const target = internalSink(sink), next = structuredClone(state), deliveries = []
  const current = new Map(alerts.map(alert => [alert.id, alert]))
  // A partial source may resolve only alert IDs it could actually evaluate.
  const considered = assessed === undefined ? new Set([...Object.keys(next), ...current.keys()]) : new Set(assessed)
  if ([...current.keys()].some(id => !considered.has(id))) throw Error('opsAlertOutsideAssessment')
  for (const id of considered) {
    const previous = next[id] ?? {}, active = current.has(id)
    if (!active && !previous.active) continue
    if (active && previous.active && now - (previous.lastSent ?? 0) < 30 * 60_000) continue
    const event = { version: 1, id, state: active ? 'firing' : 'resolved', observedAt: new Date(now).toISOString(),
      ...(typeof previous.incidentId === 'string' ? { incidentId: previous.incidentId } : {}),
      ...(current.get(id) ?? { owner: 'repository-maintainers', runbook: 'docs/operations/observability.md', action: 'Confirm recovery against the original failing signal.' }) }
    try {
      const response = await fetchImpl(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event), signal: AbortSignal.timeout(3_000), redirect: 'error' })
      if (!response.ok) throw Error('opsAlertDeliveryFailed')
      next[id] = { ...previous, active, lastSent: now }; deliveries.push({ id, state: event.state, delivered: true })
    } catch {
      // No endpoint or upstream error body in logs.
      next[id] = { ...previous, lastFailed: now }; deliveries.push({ id, state: event.state, delivered: false })
    }
  }
  return { state: next, deliveries, healthy: deliveries.every(delivery => delivery.delivered) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [logs, stateFile] = process.argv.slice(2)
  if (!logs || !stateFile || !process.env.OPS_DATABASE_URL || !process.env.OPS_INTERNAL_ALERT_SINK) throw Error('opsMonitorInputsRequired')
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: process.env.OPS_DATABASE_URL, max: 1, connectionTimeoutMillis: 5_000 })
  let database
  try { database = await databaseSignals(pool) } catch { database = { databaseAvailable: 0 } } finally { await pool.end() }
  const lines = (await readFile(logs, 'utf8')).split('\n'), observedAt = Date.now()
  const requests = requestSlis(lines, observedAt), outcomes = requestOutcomes(lines, observedAt)
  let state = {}
  try { state = JSON.parse(await readFile(stateFile, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw Error('opsAlertStateInvalid') }
  const { alerts, assessed } = operationalAlertAssessment({ requests, database })
  const result = await notifyAlerts(alerts, { state, assessed, sink: process.env.OPS_INTERNAL_ALERT_SINK })
  await writeFile(`${stateFile}.tmp`, JSON.stringify(result.state), { mode: 0o600 }); await rename(`${stateFile}.tmp`, stateFile)
  console.log(JSON.stringify({ observedAt: new Date(observedAt).toISOString(), requests, outcomes, database, deliveries: result.deliveries, healthy: result.healthy }))
  if (!result.healthy) process.exitCode = 1
}
