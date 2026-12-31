import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import type { Pool } from 'pg'

const liveEvents: unknown[][] = []
let sessionUser: string | null = 'alice'
let discoveryCalls: unknown[][] = []

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../api-auth.ts', {
  getApiSession: async () => (sessionUser ? { user: { id: sessionUser }, session: { id: 'sess-1' } } : null),
})
stub('../live/lists.ts', {
  ownerIntegrationSettingsChanged: async (_pool: unknown, userId: string) => {
    liveEvents.push(['integration_settings', userId])
  },
  workspaceListChanged: async (_pool: unknown, workspaceId: string, kinds: readonly string[]) => {
    liveEvents.push(['workspace_list', workspaceId, kinds])
  },
})

const { normalizeDiscoveredTool } = await import('./mcp-schema')
const { McpDiscoveryService } = await import('./mcp-discovery')
const { PluginError } = await import('./contracts')

test('normalizeDiscoveredTool strips prototype pollution keys, bounds depth, handles circular graphs, and preserves string type', () => {
  const circular: Record<string, unknown> = {
    type: 123,
    properties: {
      query: { type: 'string', description: 'search\0term', minLength: 1 },
      __proto__: { type: 'string' },
      constructor: { type: 'string' },
    },
    required: ['query'],
    evilCustomField: 'ignored',
  }
  ;(circular.properties as Record<string, unknown>).self = circular

  const tool = normalizeDiscoveredTool(
    {
      name: 'linear.search_issues',
      description: 'Search issues\0',
      inputSchema: circular,
      annotations: { readOnlyHint: true, destructiveHint: false, allowAskDeny: true },
    },
    new Map([['linear.search_issues', false]]),
  )
  assert.ok(tool)
  assert.equal(tool.schemaTruncated, true)
  assert.equal(tool.inputSchema.type, 'object', 'non-string type falls back to object after spreading record')
  assert.deepEqual(tool.inputSchema.required, ['query'])
  assert.equal('evilCustomField' in tool.inputSchema, false)
  const props = tool.inputSchema.properties as Record<string, Record<string, unknown>>
  assert.equal(props.query?.description, 'searchterm')
  assert.equal(Object.prototype.hasOwnProperty.call(props, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(props, 'constructor'), false)
  assert.equal(tool.enabled, false, 'preserves existing user toggle across re-discovery')
  assert.equal(tool.description, 'Search issues')
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false })
  assert.equal(normalizeDiscoveredTool({ name: 'invalid tool name!' }, new Map()), null)
})

interface FakeDbState {
  personalServers: Map<string, { id: string; user_id: string; name: string; enabled: boolean; revision: number }>
  workspaceServers: Map<string, { id: string; workspace_id: string; name: string; enabled: boolean; revision: number }>
  personalTools: Map<string, Map<string, { enabled: boolean; description: string; available: boolean }>>
  lockOrder: string[]
}

function makeFakePool(state: FakeDbState) {
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: 0 }

    if (text.startsWith('SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2')) {
      const row = state.personalServers.get(String(params[0]))
      const ok = row && row.user_id === String(params[1])
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 }
    }
    if (text.startsWith('SELECT revision FROM personal_mcp_servers WHERE id=$1 AND user_id=$2')) {
      const row = state.personalServers.get(String(params[0]))
      const ok = row && row.user_id === String(params[1])
      return { rows: ok ? [{ revision: row.revision }] : [], rowCount: ok ? 1 : 0 }
    }
    if (text.startsWith('UPDATE personal_mcp_servers SET connection_status=')) {
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('SELECT tool_name,enabled FROM mcp_server_tools')) {
      const map = state.personalTools.get(String(params[0])) ?? new Map()
      return { rows: [...map.entries()].map(([tool_name, v]) => ({ tool_name, enabled: v.enabled })), rowCount: map.size }
    }
    if (text.startsWith('SELECT tool_name AS name,enabled,description,available FROM mcp_server_tools')) {
      const map = state.personalTools.get(String(params[0])) ?? new Map()
      const rows = [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, v]) => ({ name, ...v }))
      return { rows, rowCount: rows.length }
    }
    if (text.startsWith('UPDATE mcp_server_tools SET available=false')) {
      const map = state.personalTools.get(String(params[0]))
      if (map) for (const entry of map.values()) entry.available = false
      return { rows: [], rowCount: map?.size ?? 0 }
    }
    if (text.startsWith('INSERT INTO mcp_server_tools')) {
      const [serverId, toolName, desc] = params as [string, string, string]
      let map = state.personalTools.get(serverId)
      if (!map) { map = new Map(); state.personalTools.set(serverId, map) }
      const existing = map.get(toolName)
      map.set(toolName, { enabled: existing ? existing.enabled : true, description: desc, available: true })
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('SELECT enabled FROM mcp_server_tools WHERE server_id=$1 AND tool_name=$2')) {
      state.lockOrder.push(String(params[1]))
      const entry = state.personalTools.get(String(params[0]))?.get(String(params[1]))
      return { rows: entry ? [{ enabled: entry.enabled }] : [], rowCount: entry ? 1 : 0 }
    }
    if (text.startsWith('UPDATE mcp_server_tools SET enabled=$3')) {
      const entry = state.personalTools.get(String(params[0]))?.get(String(params[1]))
      if (entry) entry.enabled = Boolean(params[2])
      return { rows: [], rowCount: entry ? 1 : 0 }
    }
    throw new Error(`Unhandled SQL in test fake: ${text}`)
  }

  const client = { query, release: () => {} }
  return { query, connect: async () => client } as unknown as Pool
}

test('discoverTools paginates with timeout, preserves toggles, sorts batch locks, enforces personal ownership, and handles timeouts cleanly', async () => {
  const serverId = randomUUID()
  const state: FakeDbState = {
    personalServers: new Map([[serverId, { id: serverId, user_id: 'alice', name: 'Linear MCP', enabled: true, revision: 1 }]]),
    workspaceServers: new Map(),
    personalTools: new Map([[serverId, new Map([['search_issues', { enabled: false, description: 'old', available: true }]])]]),
    lockOrder: [],
  }
  const pool = makeFakePool(state)
  liveEvents.length = 0

  let simulateHang = false
  const service = new McpDiscoveryService(
    pool,
    {
      listMcp: async userId => (userId === 'alice'
        ? [{ id: serverId, name: 'Linear MCP', url: 'https://mcp.example.test', transport: 'http', enabled: true, revision: 1, authKind: 'header', createdAt: new Date().toISOString() }]
        : []),
      mcpConnection: async () => ({
        id: serverId, name: 'Linear MCP', url: 'https://mcp.example.test', transport: 'http' as const,
        enabled: true, revision: 1, authKind: 'header' as const, createdAt: new Date().toISOString(),
        headers: { Authorization: 'Bearer super-secret-token' },
        disabledTools: [],
      }),
      membership: pool,
    },
    {
      member: async () => ({ kind: 'team' as const }),
      detail: async () => { throw new Error('unused') },
      connection: async () => { throw new Error('unused') },
    },
    {
      transport: () => ({ fetch: globalThis.fetch, close: async () => {} }),
      connect: (async () => ({
        listTools: async ({ params, options }: { params?: { cursor?: string }; options?: { signal?: AbortSignal } }) => {
          if (simulateHang) {
            return await new Promise((_resolve, reject) => {
              const keepAlive = setTimeout(() => reject(new Error('keepAlive expired')), 5_000)
              options?.signal?.addEventListener('abort', () => {
                clearTimeout(keepAlive)
                reject(new Error('Request timed out'))
              }, { once: true })
            })
          }
          if (!params?.cursor) {
            return {
              tools: [{
                name: 'search_issues',
                description: 'Search with Bearer super-secret-token',
                inputSchema: { type: 'object', properties: { query: { type: 'string' }, __proto__: { type: 'string' } } },
              }],
              nextCursor: 'page-2',
            }
          }
          return {
            tools: [{ name: 'create_comment', description: 'Add comment', inputSchema: { type: 'object' } }],
            nextCursor: undefined,
          }
        },
        close: async () => {},
      })) as unknown as NonNullable<ConstructorParameters<typeof McpDiscoveryService>[3]>['connect'],
    },
  )

  // Another user (bob) cannot discover, list, or toggle alice's personal MCP (2026-11-27-1700)
  await assert.rejects(
    service.discoverTools('bob', serverId, { scope: 'personal', timeoutMs: 5_000 }),
    (err: unknown) => err instanceof PluginError && err.code === 'mcpNotFound' && err.status === 404,
  )
  await assert.rejects(
    service.setTools('bob', serverId, { scope: 'personal', tools: [{ name: 'search_issues', enabled: true }] }),
    (err: unknown) => err instanceof PluginError && err.code === 'mcpNotFound' && err.status === 404,
  )

  const result = await service.discoverTools('alice', serverId, { scope: 'personal', timeoutMs: 5_000 })
  assert.equal(result.status, 'connected')
  assert.equal(result.tools.length, 2)
  assert.equal(result.tools[0]!.name, 'search_issues')
  assert.equal(result.tools[0]!.enabled, false, 'keeps user disabled toggle across re-discovery')
  assert.ok(!result.tools[0]!.description.includes('super-secret-token'), 'redacts secret headers from tool descriptions')
  assert.equal(result.tools[1]!.name, 'create_comment')
  assert.equal(result.tools[1]!.enabled, true)

  // Batch per-tool enable/disable locks rows in sorted tool_name order to avoid deadlocks
  state.lockOrder.length = 0
  const toggled = await service.setTools('alice', serverId, {
    scope: 'personal',
    tools: [
      { name: 'search_issues', enabled: true, expectedEnabled: false },
      { name: 'create_comment', enabled: false, expectedEnabled: true },
    ],
  })
  assert.deepEqual(state.lockOrder, ['create_comment', 'search_issues'])
  assert.deepEqual(
    toggled.tools.map(t => [t.name, t.enabled]),
    [['create_comment', false], ['search_issues', true]],
  )
  await assert.rejects(
    service.setTools('alice', serverId, {
      scope: 'personal',
      tools: [{ name: 'create_comment', enabled: true, expectedEnabled: true }],
    }),
    (err: unknown) => err instanceof PluginError && err.code === 'mcpConnectionChanged' && err.status === 409,
  )

  simulateHang = true
  const timedOut = await service.discoverTools('alice', serverId, { scope: 'personal', timeoutMs: 1_000 })
  assert.equal(timedOut.status, 'check_failed')
  assert.equal(timedOut.tools.length, 0)
  assert.ok(timedOut.failureReason)
})

test('MCP discovery and per-tool toggle HTTP routes enforce Stripe contract, auth, and origin checks', async () => {
  discoveryCalls = []
  stub('./runtime.ts', {
    mcpDiscovery: {
      discoverTools: async (...args: unknown[]) => {
        discoveryCalls.push(['discover', ...args])
        return { serverId: args[1], scope: 'personal', status: 'connected', discoveredAt: '2026-12-31T00:00:00.000Z', durationMs: 12, failureReason: null, tools: [] }
      },
      listTools: async (...args: unknown[]) => {
        discoveryCalls.push(['listTools', ...args])
        return { serverId: args[1], scope: args[2], tools: [] }
      },
      setTools: async (...args: unknown[]) => {
        discoveryCalls.push(['setTools', ...args])
        return { serverId: args[1], scope: 'personal', tools: [{ name: 'search', enabled: false, description: '', available: true }] }
      },
    },
  })

  const discoverRoute = await import('../../app/api/integrations/mcp/[id]/discover/route')
  const toolsRoute = await import('../../app/api/integrations/mcp/[id]/tools/route')

  const serverId = randomUUID()
  const makeReq = (path: string, method: string, body?: unknown, origin = 'https://mikka.test') =>
    new Request(`https://mikka.test${path}`, {
      method,
      headers: {
        origin,
        'content-type': 'application/json',
        cookie: 'better-auth.session_token=fixture-session',
        'Idempotency-Key': 'idem-key-1234',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  sessionUser = null
  assert.equal((await discoverRoute.POST(makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', {}), { params: Promise.resolve({ id: serverId }) })).status, 401)
  assert.equal((await toolsRoute.GET(makeReq(`/api/integrations/mcp/${serverId}/tools`, 'GET'), { params: Promise.resolve({ id: serverId }) })).status, 401)

  sessionUser = 'alice'
  assert.equal((await discoverRoute.POST(makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', {}, 'https://evil.test'), { params: Promise.resolve({ id: serverId }) })).status, 403)
  assert.equal((await toolsRoute.PATCH(makeReq(`/api/integrations/mcp/${serverId}/tools`, 'PATCH', { scope: 'personal', tools: [{ name: 'search', enabled: false }] }, 'https://evil.test'), { params: Promise.resolve({ id: serverId }) })).status, 403)

  const badUuid = await discoverRoute.POST(makeReq('/api/integrations/mcp/not-a-uuid/discover', 'POST', {}), { params: Promise.resolve({ id: 'not-a-uuid' }) })
  assert.equal(badUuid.status, 400)
  assert.ok(badUuid.headers.get('X-Request-Id'))

  const okDiscover = await discoverRoute.POST(
    makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', { scope: 'personal', timeoutMs: 8_000 }),
    { params: Promise.resolve({ id: serverId }) },
  )
  assert.equal(okDiscover.status, 200)
  assert.ok(okDiscover.headers.get('X-Request-Id'))
  assert.equal(okDiscover.headers.get('Idempotency-Key'), 'idem-key-1234')

  const okList = await toolsRoute.GET(
    makeReq(`/api/integrations/mcp/${serverId}/tools?scope=personal`, 'GET'),
    { params: Promise.resolve({ id: serverId }) },
  )
  assert.equal(okList.status, 200)

  const okTools = await toolsRoute.PATCH(
    makeReq(`/api/integrations/mcp/${serverId}/tools`, 'PATCH', { scope: 'personal', tools: [{ name: 'search', enabled: false }] }),
    { params: Promise.resolve({ id: serverId }) },
  )
  assert.equal(okTools.status, 200)
  assert.equal(discoveryCalls.length, 3)
})
