import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const maxEventBytes = 4096
const dedupeWindowMs = 30 * 60_000
const defaultStateFile = '/tmp/mikka-ops-alert-forwarder-state.json'
const runbook = 'https://github.com/aspectly-labs/mikka-cloud/blob/main/docs/operations/observability.md'

function parseEvent(body) {
  let event
  try { event = JSON.parse(body) } catch { return null }
  if (event?.version !== 1 || typeof event.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(event.id)
      || !['firing', 'resolved'].includes(event.state) || typeof event.observedAt !== 'string'
      || !Number.isFinite(Date.parse(event.observedAt))
      || (event.incidentId !== undefined && (typeof event.incidentId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(event.incidentId)))
      || (event.state === 'firing' && !Number.isFinite(event.value))) return null
  return event
}

function slackMessage(event) {
  const time = new Date(event.observedAt).toISOString()
  const value = event.state === 'firing' ? ` (value: ${event.value})` : ''
  return {
    text: `Mikka Ops: ${event.state.toUpperCase()} — ${event.id}${value}\nObserved: ${time}\nRunbook: ${runbook}`,
    unfurl_links: false,
    unfurl_media: false,
  }
}

async function readState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed?.version !== 1 || !parsed.alerts || typeof parsed.alerts !== 'object' || Array.isArray(parsed.alerts)) throw Error('opsAlertReceiptStateInvalid')
    for (const [id, entry] of Object.entries(parsed.alerts))
      if (!/^[a-zA-Z0-9-]{1,64}$/.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry) || ('active' in entry && typeof entry.active !== 'boolean') || ('resolvedHistory' in entry && !Array.isArray(entry.resolvedHistory))) throw Error('opsAlertReceiptStateInvalid')
    return parsed
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, alerts: {} }
    throw error
  }
}

async function writeState(file, state) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

function duplicate(event, entry, receivedAt) {
  const observedAt = Date.parse(event.observedAt)
  if (!entry) return false
  if (event.state === 'firing') {
    if (Number.isFinite(Date.parse(entry.lastResolvedAt)) && observedAt < Date.parse(entry.lastResolvedAt)) return true
    if (!entry.active) return false
    if (Number.isFinite(Date.parse(entry.activeSince)) && observedAt < Date.parse(entry.activeSince)) return true
    if (Number.isFinite(Date.parse(entry.lastFiringAt)) && observedAt < Date.parse(entry.lastFiringAt)) return true
    return Number.isFinite(entry.lastFiringReceivedAt) && receivedAt - entry.lastFiringReceivedAt < dedupeWindowMs
  }
  if (!entry.active) return true
  if (Number.isFinite(Date.parse(entry.activeSince)) && observedAt < Date.parse(entry.activeSince)) return true
  return Number.isFinite(Date.parse(entry.lastFiringAt)) && observedAt < Date.parse(entry.lastFiringAt)
}

function record(event, entry, receivedAt) {
  const observedAt = new Date(event.observedAt).toISOString()
  if (event.state === 'firing') {
    const previousFiringAt = Date.parse(entry?.lastFiringAt)
    return { ...entry, active: true,
      incidentId: entry?.active ? entry.incidentId ?? event.incidentId ?? randomUUID() : event.incidentId ?? randomUUID(),
      activeSince: entry?.active ? entry.activeSince : observedAt,
      lastFiringAt: Number.isFinite(previousFiringAt) && previousFiringAt > Date.parse(observedAt) ? entry.lastFiringAt : observedAt,
      lastFiringReceivedAt: receivedAt }
  }
  const history = Array.isArray(entry?.resolvedHistory) ? entry.resolvedHistory : []
  const incidentSince = typeof entry?.activeSince === 'string' ? entry.activeSince : observedAt
  const incidentId = typeof entry?.incidentId === 'string' ? entry.incidentId : typeof event.incidentId === 'string' ? event.incidentId : randomUUID()
  return { ...entry, incidentId, active: false, lastResolvedAt: observedAt, lastResolvedReceivedAt: receivedAt,
    resolvedHistory: [...history, { incidentId, incidentSince, resolvedAt: observedAt }].slice(-32) }
}

function validTime(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value))
}

function validIncidentId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(value)
}

function canonicalTime(value) {
  return new Date(Date.parse(value)).toISOString()
}

function receipts(state, pending) {
  const alerts = { ...state.alerts }
  for (const [id, entry] of pending) alerts[id] = entry
  return {
    version: 1,
    activeAlerts: Object.entries(alerts).filter(([, entry]) => entry?.active).map(([id]) => id).sort(),
    activeAlertDetails: Object.fromEntries(Object.entries(alerts).filter(([, entry]) => entry?.active)
      .map(([id, entry]) => [id, { ...(validIncidentId(entry.incidentId) ? { incidentId: entry.incidentId } : {}), ...(validTime(entry.activeSince) ? { activeSince: canonicalTime(entry.activeSince) } : {}),
        ...(validTime(entry.lastFiringAt) ? { lastFiringAt: canonicalTime(entry.lastFiringAt) } : {}) }])),
    resolvedAlerts: Object.fromEntries(Object.entries(alerts)
      .map(([id, entry]) => {
        const history = (Array.isArray(entry?.resolvedHistory) ? entry.resolvedHistory : [])
          .map(value => typeof value === 'string' ? { incidentSince: value, resolvedAt: value } : value)
          .filter(value => value && validTime(value.incidentSince) && validTime(value.resolvedAt))
          .map(value => ({ ...(validIncidentId(value.incidentId) ? { incidentId: value.incidentId } : {}),
            incidentSince: canonicalTime(value.incidentSince), resolvedAt: canonicalTime(value.resolvedAt) }))
        if (validTime(entry?.lastResolvedAt) && !history.some(value => value.resolvedAt === canonicalTime(entry.lastResolvedAt))) {
          const resolvedAt = canonicalTime(entry.lastResolvedAt)
          history.push({ ...(validIncidentId(entry.incidentId) ? { incidentId: entry.incidentId } : {}),
            incidentSince: validTime(entry.activeSince) ? canonicalTime(entry.activeSince) : resolvedAt, resolvedAt })
        }
        return [id, history.sort((a, b) => Date.parse(a.resolvedAt) - Date.parse(b.resolvedAt))]
      })
      .filter(([, history]) => history.length > 0)),
  }
}

async function forward(request, webhook, path, stateFile, serialize, pending) {
  if (request.url !== path) return { status: 404 }
  if (request.method === 'GET') {
    return serialize(async () => {
      const state = await readState(stateFile)
      if (pending.size > 0) {
        for (const [id, entry] of pending) state.alerts[id] = entry
        try {
          await writeState(stateFile, state)
          for (const id of pending.keys()) pending.delete(id)
        } catch { /* Keep the overlay visible; a later POST or GET retries the durable write. */ }
      }
      return { status: 200, body: `${JSON.stringify(receipts(state, pending))}\n` }
    })
  }
  if (request.method !== 'POST') return { status: 405 }
  if (request.headers['content-type'] !== 'application/json') return { status: 415 }
  if (Number(request.headers['content-length']) > maxEventBytes) return { status: 413 }
  const chunks = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxEventBytes) return { status: 413 }
    chunks.push(chunk)
  }
  const event = parseEvent(Buffer.concat(chunks, bytes))
  if (!event) return { status: 400 }
  return serialize(async () => {
    const receivedAt = Date.now(), state = await readState(stateFile)
    const pendingEntry = pending.get(event.id)
    const entry = pendingEntry ?? state.alerts[event.id]
    const observedAt = Date.parse(event.observedAt)
    const staleResolution = event.state === 'resolved' && entry?.active
      && ((Number.isFinite(Date.parse(entry.activeSince)) && observedAt < Date.parse(entry.activeSince))
        || (Number.isFinite(Date.parse(entry.lastFiringAt)) && observedAt < Date.parse(entry.lastFiringAt)))
    if (staleResolution) {
      if (pending.size > 0) {
        for (const [id, pendingState] of pending) state.alerts[id] = pendingState
        try {
          await writeState(stateFile, state)
          pending.clear()
        } catch { /* The overlay remains visible and a later read or write retries it. */ }
      }
      return { status: 409 }
    }
    if (event.incidentId !== undefined && entry?.active && typeof entry.incidentId === 'string' && entry.incidentId !== event.incidentId) {
      if (pending.size > 0) {
        for (const [id, pendingState] of pending) state.alerts[id] = pendingState
        try { await writeState(stateFile, state); pending.clear() } catch { /* retry remains visible in the overlay */ }
      }
      return { status: 409 }
    }
    if (duplicate(event, entry, receivedAt)) {
      let nextEntry = entry
      if (event.state === 'firing' && entry?.active) {
        const observedAt = new Date(event.observedAt).toISOString()
        if (!Number.isFinite(Date.parse(entry.lastFiringAt)) || Date.parse(entry.lastFiringAt) < Date.parse(observedAt))
          nextEntry = { ...entry, lastFiringAt: observedAt }
      }
      if (pendingEntry || nextEntry !== entry) {
        if (!pending.has(event.id) && pending.size >= 1024) pending.delete(pending.keys().next().value)
        pending.set(event.id, nextEntry)
      }
      if (pending.size > 0) {
        for (const [id, pendingState] of pending) state.alerts[id] = pendingState
        await writeState(stateFile, state)
        pending.clear()
      }
      return { status: 204 }
    }
    const response = await fetch(webhook, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(slackMessage(event)),
      signal: AbortSignal.timeout(2000), redirect: 'error',
    })
    void response.body?.cancel().catch(() => {})
    // Acknowledge only after Slack accepts the event; the monitor owns retries.
    if (response.status !== 200) return { status: 502 }
    const nextEntry = record(event, entry, receivedAt)
    if (!pending.has(event.id) && pending.size >= 1024) pending.delete(pending.keys().next().value)
    pending.set(event.id, nextEntry)
    for (const [id, pendingState] of pending) state.alerts[id] = pendingState
    await writeState(stateFile, state)
    pending.clear()
    return { status: 204 }
  })
}

export async function configureOpsAlertForwarder(env) {
  const webhook = env.OPS_ALERT_SLACK_WEBHOOK_URL
  if (webhook === undefined) return
  if (!/^https:\/\/hooks\.slack\.com\/services\/[a-zA-Z0-9]+\/[a-zA-Z0-9]+\/[a-zA-Z0-9_-]+$/.test(webhook)) {
    throw Error('opsAlertSlackWebhookInvalid')
  }
  delete env.OPS_ALERT_SLACK_WEBHOOK_URL
  const stateFile = env.OPS_ALERT_FORWARDER_STATE_FILE ?? defaultStateFile
  delete env.OPS_ALERT_FORWARDER_STATE_FILE
  const path = '/ops-alerts/' + randomUUID()
  const pending = new Map()
  let chain = Promise.resolve()
  const serialize = work => {
    const result = chain.then(work, work)
    chain = result.then(() => {}, () => {})
    return result
  }
  const server = createServer(async (request, response) => {
    let result
    try { result = await forward(request, webhook, path, stateFile, serialize, pending) } catch { result = { status: 502 } }
    response.writeHead(result.status, { connection: 'close', ...(result.body ? { 'content-type': 'application/json' } : {}) }).end(result.body)
  })
  server.setTimeout(2_500, socket => socket.destroy())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  env.OPS_INTERNAL_ALERT_SINK = `http://127.0.0.1:${server.address().port}${path}`
  return server
}
