import { boundedBytes, boundedJson } from '@mikka/protocol/bounded-json'
import type { RunAssignment } from '@mikka/protocol'
import { trustedServerEndpoint } from './trusted-endpoint'

type Host = {
  endpoint: URL
  fetch: typeof fetch
  signal: AbortSignal
  headers?: Record<string, string>
  check?(): void
}

// The Mikka endpoint returns one JSON-RPC reply, as JSON or one SSE event.
async function readReply(response: Response, limit: number) {
  if (response.headers.get('content-type')?.split(';')[0] !== 'text/event-stream') return boundedJson(response, limit)
  const bytes = response.body && await boundedBytes(response.body, limit)
  if (!bytes) throw new RangeError('Missing or oversized MCP response')
  const lines = new TextDecoder().decode(bytes).split(/\r?\n/).filter(line => line.startsWith('data:'))
  if (lines.length !== 1) throw new Error('Expected a single MCP reply')
  return JSON.parse(lines[0].slice(5))
}

/** Each caller owns its session, cancellation and protocol negotiation. */
export async function runMcp(host: Host, assigned: NonNullable<RunAssignment['mcp']>, kind: 'mailbox' | 'drive', stateless = false) {
  const unavailable = () => new Error(`Run ${kind} unavailable`)
  const endpoint = URL.parse(assigned.url)
  if (!endpoint || endpoint.href !== host.endpoint.href || !trustedServerEndpoint(endpoint) ||
      !/^mkw_[A-Za-z0-9_-]{43}$/.test(assigned.token)) throw unavailable()
  const lifetime = new AbortController()
  const active = () => { if (lifetime.signal.aborted || host.signal.aborted) throw unavailable(); host.check?.() }
  const drive = kind === 'drive'
  let nextId = 0, session: string | null = null, version = stateless ? '2025-06-18' : '2025-03-26'
  const rpc = async (method: string, params: unknown, signal?: AbortSignal) => {
    active()
    const id = method === 'notifications/initialized' ? undefined : ++nextId
    const response = await host.fetch(endpoint, { method: 'POST', redirect: 'error',
      headers: { ...host.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${assigned.token}`, 'MCP-Protocol-Version': version, ...(session ? { 'Mcp-Session-Id': session } : {}) },
      signal: AbortSignal.any([host.signal, lifetime.signal, AbortSignal.timeout(drive ? 30_000 : 15_000), ...(signal ? [signal] : [])]),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) lifetime.abort()
      await response.body?.cancel()
      throw unavailable()
    }
    session = response.headers.get('mcp-session-id') ?? session
    if (session && session.length > 256) throw unavailable()
    if (!id) { await response.body?.cancel(); active(); return null }
    const packet = await readReply(response, drive ? 8 * 1024 * 1024 : 1024 * 1024)
    active()
    if (packet?.jsonrpc !== '2.0' || packet.id !== id || packet.error || !packet.result) throw unavailable()
    return packet.result
  }
  active()
  if (!stateless) {
    const initialized = await rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: `mikka-run-${kind}`, version: '1' } })
    if (!['2025-03-26', '2025-06-18', '2025-11-25'].includes(initialized.protocolVersion)) throw unavailable()
    version = initialized.protocolVersion
    await rpc('notifications/initialized', {})
  }
  return { rpc, active, close: async () => lifetime.abort() }
}
