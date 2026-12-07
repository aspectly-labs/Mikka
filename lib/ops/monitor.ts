import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { databaseSignals, internalSink, notifyAlerts, operationalAlertAssessment, recordProbeFailure } from '../../scripts/ops/monitor.mjs'

type State = Record<string, { active?: boolean; lastSent?: number; lastFailed?: number; lastRecordedAt?: number; notifiedActive?: boolean; incidentId?: string; incidentStartedAt?: number; receiptIncidents?: string[]; recordedResolutions?: number[] }>
type NotificationStatus = 'not_configured' | 'delivered' | 'failed'
type StoredState = { rowId: string | null; state: State }

async function readMonitorState(pool: Pool): Promise<StoredState> {
  let client
  try { client = await pool.connect() } catch (error) {
    throw new Error('opsMonitorStateReadFailed', { cause: error })
  }
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='5s'")
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mikka-ops-monitor',0))")
    const row = (await client.query('SELECT id,state FROM ops_monitor_observations ORDER BY "observedAt" DESC,id DESC LIMIT 1')).rows[0]
    await client.query('COMMIT')
    return { rowId: row?.id ?? null, state: row?.state ?? {} }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw new Error('opsMonitorStateReadFailed', { cause: error })
  } finally { client.release() }
}

async function alertReceipt(sink: string | undefined) {
  const empty = { active: new Set<string>(), activeSince: new Map<string, number>(), activeIncidents: new Map<string, string>(), activeLastFiring: new Map<string, number>(), resolved: new Map<string, Array<{ key: string; since: number; resolvedAt: number }>>() }
  if (!sink) return empty
  try {
    const response = await fetch(internalSink(sink), { method: 'GET', signal: AbortSignal.timeout(1_000), redirect: 'error' })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return empty
    }
    const receipt = await response.json()
    if (receipt?.version !== 1 || !Array.isArray(receipt.activeAlerts)) return empty
    const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id)
    const activeSince = new Map<string, number>(), activeIncidents = new Map<string, string>(), activeLastFiring = new Map<string, number>()
    if (receipt.activeAlertDetails && typeof receipt.activeAlertDetails === 'object') {
      for (const [id, detail] of Object.entries(receipt.activeAlertDetails)) {
        if (!validId(id) || typeof detail !== 'object' || detail === null) continue
        if ('activeSince' in detail && typeof detail.activeSince === 'string') {
          const startedAt = Date.parse(detail.activeSince)
          if (Number.isFinite(startedAt)) activeSince.set(id, startedAt)
        }
        if ('incidentId' in detail && typeof detail.incidentId === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(detail.incidentId)) activeIncidents.set(id, detail.incidentId)
        if ('lastFiringAt' in detail && typeof detail.lastFiringAt === 'string') {
          const lastFiringAt = Date.parse(detail.lastFiringAt)
          if (Number.isFinite(lastFiringAt)) activeLastFiring.set(id, lastFiringAt)
        }
      }
    }
    const resolved = new Map<string, Array<{ key: string; since: number; resolvedAt: number }>>()
    if (receipt.resolvedAlerts && typeof receipt.resolvedAlerts === 'object') {
      for (const [id, value] of Object.entries(receipt.resolvedAlerts)) {
        const values = (Array.isArray(value) ? value : [value]).map(item => {
          if (typeof item === 'string') return { key: item, since: Date.parse(item), resolvedAt: Date.parse(item) }
          if (item && typeof item === 'object' && 'incidentSince' in item && 'resolvedAt' in item && typeof item.incidentSince === 'string' && typeof item.resolvedAt === 'string') {
            const key = 'incidentId' in item && typeof item.incidentId === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(item.incidentId) ? item.incidentId : item.incidentSince
            return { key, since: Date.parse(item.incidentSince), resolvedAt: Date.parse(item.resolvedAt) }
          }
          return { key: '', since: NaN, resolvedAt: NaN }
        }).filter(item => item.key && Number.isFinite(item.since) && Number.isFinite(item.resolvedAt)).sort((a, b) => a.resolvedAt - b.resolvedAt)
        if (validId(id) && values.length > 0) resolved.set(id, values)
      }
    }
    return { active: new Set(receipt.activeAlerts.filter(validId)), activeSince, activeIncidents, activeLastFiring, resolved }
  } catch { return empty }
}

function assessedState(previous: State, alerts: Array<{ id: string }>, assessed: string[], now: Date) {
  const state: State = structuredClone(previous), active = new Set(alerts.map(alert => alert.id))
  const transitions = []
  for (const id of assessed) {
    const old = state[id] ?? {}, isActive = active.has(id)
    if (isActive !== Boolean(old.active) || isActive && now.getTime() - (old.lastRecordedAt ?? 0) >= 30 * 60_000) {
      transitions.push({ id, state: isActive ? 'firing' : 'resolved', observedAt: now.toISOString() })
      const legacyIncidentId = `legacy-${old.lastRecordedAt ?? now.getTime()}`
      const incidentId = isActive ? old.active ? old.incidentId ?? legacyIncidentId : randomUUID() : old.incidentId ?? legacyIncidentId
      const incidentStartedAt = isActive ? old.active ? old.incidentStartedAt ?? old.lastRecordedAt ?? now.getTime() : now.getTime() : old.incidentStartedAt ?? old.lastRecordedAt
      const recordedResolutions = isActive ? old.recordedResolutions ?? [] : [...old.recordedResolutions ?? [], now.getTime()].slice(-32)
      const receiptIncidents = isActive ? old.receiptIncidents ?? [] : [...old.receiptIncidents ?? [], incidentId].slice(-32)
      state[id] = { ...old, active: isActive, incidentId, incidentStartedAt, lastRecordedAt: now.getTime(), receiptIncidents, recordedResolutions }
    }
  }
  return { state, transitions }
}

async function deliverAlerts(alerts: unknown[], previous: State, assessed: string[], sink: string | undefined, now: Date) {
  if (!sink) return { notificationStatus: 'not_configured' as NotificationStatus, deliveryState: null as State | null }
  // Delivery uses its own successful-send state, not the DB-recorded active state.
  const priorDelivery = Object.fromEntries(Object.entries(previous).filter(([id]) => id !== '__providerEgressCollector').map(([id, value]) => [id, { ...value, active: value.notifiedActive ?? false }]))
  const result = await notifyAlerts(alerts, { sink, now: now.getTime(), state: priorDelivery, assessed })
  return { notificationStatus: result.healthy ? 'delivered' as NotificationStatus : 'failed' as NotificationStatus, deliveryState: result.state as State }
}

async function persistObservation(pool: Pool, input: {
  expectedRowId: string | null; id: string; now: Date; signals: Record<string, number>; alerts: unknown[]; transitions: unknown[]; state: State; notificationStatus: NotificationStatus
}) {
  let client
  try { client = await pool.connect() } catch (error) {
    throw new Error('opsMonitorPersistFailed', { cause: error })
  }
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='5s'")
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mikka-ops-monitor',0))")
    const latest = (await client.query('SELECT id,state->\'__providerEgressCollector\' AS collector FROM ops_monitor_observations ORDER BY "observedAt" DESC,id DESC LIMIT 1')).rows[0]
    if ((latest?.id ?? null) !== input.expectedRowId) throw Object.assign(new Error('opsMonitorStateConflict'), { code: 'opsMonitorStateConflict' })
    const state = structuredClone(input.state)
    if (latest?.collector) state.__providerEgressCollector = latest.collector
    await client.query('INSERT INTO ops_monitor_observations(id,"observedAt",signals,alerts,transitions,state,"notificationStatus") VALUES($1,$2,$3,$4,$5,$6,$7)',
      [input.id, input.now, JSON.stringify(input.signals), JSON.stringify(input.alerts), JSON.stringify(input.transitions), JSON.stringify(state), input.notificationStatus])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw new Error('opsMonitorPersistFailed', { cause: error })
  } finally { client.release() }
}

/** Existing minute cron records aggregates locally even when no notification forwarding is configured. */
export async function collectOperationalSignals(pool: Pool, options: { sink?: string; now?: Date } = {}) {
  const now = options.now ?? new Date()
  let signals: Record<string, number>
  try { signals = await databaseSignals(pool, now) } catch { signals = { databaseAvailable: 0 } }
  const { alerts, assessed } = operationalAlertAssessment({ requests: {}, database: signals })
  const id = randomUUID()
  const base = { id, observedAt: now.toISOString(), databaseAvailable: signals.databaseAvailable === 1, signals, alerts,
    requestLogCollection: 'runtime_log_collector_required' }

  let stored: StoredState
  try { stored = await readMonitorState(pool) } catch (error) {
    recordProbeFailure(error, 'read_state')
    // Persistence/state belongs to the same fault domain as the monitored database.
    // Notify without claiming durable dedupe; the existing receiver suppresses only
    // exact repeated active notifications until a valid recovery or its retry window.
    const fallback = await deliverAlerts(alerts, {}, assessed, options.sink, now)
    return { ...base, transitions: [], notificationStatus: fallback.notificationStatus, persisted: false }
  }

  const { state, transitions } = assessedState(stored.state, alerts, assessed, now)
  if (signals.databaseAvailable === 1 && !alerts.some(alert => alert.id === 'database-unavailable')) {
    const receipt = await alertReceipt(options.sink)
    const old = stored.state['database-unavailable']
    const startedAt = receipt.activeSince.get('database-unavailable')
    const lastFiringAt = receipt.activeLastFiring.get('database-unavailable')
    const activeWatermark = Math.max(startedAt ?? Number.NEGATIVE_INFINITY, lastFiringAt ?? Number.NEGATIVE_INFINITY)
    const staleActiveReceipt = receipt.active.has('database-unavailable') && Number.isFinite(activeWatermark) && now.getTime() < activeWatermark
    if (staleActiveReceipt) {
      for (let index = transitions.length - 1; index >= 0; index -= 1)
        if (transitions[index].id === 'database-unavailable' && transitions[index].state === 'resolved' && transitions[index].observedAt === now.toISOString()) transitions.splice(index, 1)
      if (old) state['database-unavailable'] = { ...old }
      else delete state['database-unavailable']
    }
    const processed = new Set(old?.receiptIncidents ?? [])
    const recordedTimes = new Set((old?.recordedResolutions ?? (old?.active === false && typeof old?.lastRecordedAt === 'number' ? [old.lastRecordedAt] : [])).filter(Number.isFinite))
    let currentResolutionExists = transitions.some(transition => transition.id === 'database-unavailable' && transition.state === 'resolved' && transition.observedAt === now.toISOString())
    const incidentStart = old?.incidentStartedAt ?? (old?.active ? old.lastRecordedAt : undefined)
    const coversIncident = (item: { since: number; resolvedAt: number }) => incidentStart !== undefined && item.since <= incidentStart && item.resolvedAt >= incidentStart
    const receiptItems = receipt.resolved.get('database-unavailable') ?? []
    if (currentResolutionExists && receiptItems.some(coversIncident)) {
      for (let index = transitions.length - 1; index >= 0; index -= 1)
        if (transitions[index].id === 'database-unavailable' && transitions[index].state === 'resolved' && transitions[index].observedAt === now.toISOString()) transitions.splice(index, 1)
      currentResolutionExists = false
    }
    const alreadyClosedIncident = incidentStart !== undefined && [...recordedTimes].some(value => value >= incidentStart)
    const currentIncidentId = currentResolutionExists ? state['database-unavailable']?.incidentId : undefined
    const missing = receiptItems
      .filter(item => !processed.has(item.key) && !recordedTimes.has(item.resolvedAt) && item.key !== currentIncidentId && !(alreadyClosedIncident && coversIncident(item)))
    if (missing.length > 0) {
      for (const item of missing)
        transitions.push({ id: 'database-unavailable', state: 'resolved', observedAt: new Date(item.resolvedAt).toISOString() })
      transitions.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
    }
    if (missing.length > 0 || receipt.active.has('database-unavailable') || processed.size > 0) {
      const incidents = new Set([...(state['database-unavailable']?.receiptIncidents ?? old?.receiptIncidents ?? []), ...missing.map(item => item.key)])
      const resolutions = new Set([...(state['database-unavailable']?.recordedResolutions ?? old?.recordedResolutions ?? []), ...missing.map(item => item.resolvedAt)])
      state['database-unavailable'] = { ...state['database-unavailable'], ...(staleActiveReceipt ? {} : { active: false }), receiptIncidents: [...incidents].slice(-32), recordedResolutions: [...resolutions].filter(Number.isFinite).slice(-32) }
    }
    if (receipt.active.has('database-unavailable')) {
      const incidentKey = receipt.activeIncidents.get('database-unavailable') ?? (startedAt === undefined ? undefined : new Date(startedAt).toISOString())
      if (!staleActiveReceipt) {
        const alreadyRecorded = incidentKey !== undefined && processed.has(incidentKey)
        const legacyRecorded = startedAt !== undefined && (old?.lastRecordedAt ?? 0) >= startedAt && old?.active === false
        const currentTransitionRecorded = currentResolutionExists
        if (!alreadyRecorded && !legacyRecorded && !currentTransitionRecorded) {
          transitions.push({ id: 'database-unavailable', state: 'resolved', observedAt: now.toISOString() })
          const resolutions = new Set([...(state['database-unavailable']?.recordedResolutions ?? []), now.getTime()])
          state['database-unavailable'] = { ...state['database-unavailable'], recordedResolutions: [...resolutions].filter(Number.isFinite).slice(-32) }
        }
        const incidents = new Set(state['database-unavailable']?.receiptIncidents ?? [])
        if (incidentKey) incidents.add(incidentKey)
        state['database-unavailable'] = { ...state['database-unavailable'], active: false, incidentId: receipt.activeIncidents.get('database-unavailable') ?? state['database-unavailable']?.incidentId, incidentStartedAt: startedAt ?? state['database-unavailable']?.incidentStartedAt, lastRecordedAt: now.getTime(), notifiedActive: true, receiptIncidents: [...incidents].slice(-32) }
      }
    }
  }
  const delivered = await deliverAlerts(alerts, state, assessed, options.sink, now)
  const deliveryState = structuredClone(state)
  if (delivered.deliveryState) {
    for (const [alertId, value] of Object.entries(delivered.deliveryState)) {
      deliveryState[alertId] = { ...state[alertId], lastSent: value.lastSent, lastFailed: value.lastFailed, notifiedActive: value.active }
    }
  }
  try {
    await persistObservation(pool, { expectedRowId: stored.rowId, id, now, signals, alerts, transitions, state: deliveryState, notificationStatus: delivered.notificationStatus })
    return { ...base, transitions, notificationStatus: delivered.notificationStatus, persisted: true }
  } catch (error) {
    recordProbeFailure(error, 'persist')
    // The alert was already given the independent delivery chance above. Report the
    // persistence failure instead of swallowing it as a healthy collection.
    return { ...base, transitions, notificationStatus: delivered.notificationStatus, persisted: false }
  }
}
