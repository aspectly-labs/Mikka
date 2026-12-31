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

const { normalizeDiscoveredTool, normalizeMcpInputSchema } = await import('./mcp-schema')
const { McpDiscoveryService } = await import('./mcp-discovery')
const { PluginError } = await import('./contracts')

test('normalizeMcpInputSchema strips prototype pollution keys, bounds depth, and handles circular graphs safely', () => {
  const circular: Record<string, unknown> = {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'search\0term', minLength: 1 },
      __proto__: { type: 'string' },
      constructor: { type: 'string' },
    },
    required: ['query'],
    evilCustomField: 'ignored',
  }
  ;(circular.properties as Record<string, unknown>).self = circular

  const normalized = normalizeMcpInputSchema(circular)
  assert.equal(normalized.truncated, true)
  assert.equal(normalized.schema.type, 'object')
  assert.deepEqual(normalized.schema.required, ['query'])
  assert.equal('evilCustomField' in normalized.schema, false)
  const props = normalized.schema.properties as Record<string, Record<string, unknown>>
  assert.equal(props.query?.description, 'searchterm')
  assert.equal(Object.prototype.hasOwnProperty.call(props, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(props, 'constructor'), false)

  const tool = normalizeDiscoveredTool(
    {
      name: 'linear.search_issues',
      description: 'Search issues\0',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      annotations: { readOnlyHint: true, destructiveHint: false, allowAskDeny: true },
    },
    new Map([['linear.search_issues', false]]),
  )
  assert.ok(tool)
  assert.equal(tool.enabled, false, 'preserves existing user toggle across re-discovery')
  assert.equal(tool.description, 'Search issues')
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false })
  assert.equal(normalizeDiscoveredTool({ name: 'invalid tool name!' }, new Map()), null)
})

interface FakeDbState {
  personalServers: Map<string, { id: string; user_id: string; name: string; enabled: boolean; revision: number }>
  workspaceServers: Map<string, { id: string; workspace_id: string; name: string; enabled: boolean; revision: number; environment_id: string | null }>
  personalTools: Map<string, Map<string, { enabled: boolean; description: string; available: boolean }>>
  workspaceTools: Map<string, Map<string, { enabled: boolean; description: string; available: boolean }>>
  envBindings: Set<string>
  bots: Map<string, { id: string; ownerId: string | null; workspaceId: string; environmentId: string | null }>
  workspaces: Map<string, { id: string; kind: 'personal' | 'team'; members: Set<string> }>
  environments: Map<string, { id: string; workspaceId: string; scope: 'personal' | 'workspace'; ownerId: string | null }>
}

function makeFakePool(state: FakeDbState) {
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim()
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [], rowCount: 0 }

    if (text.startsWith('SELECT id,"ownerId","workspaceId","environmentId" FROM bots WHERE id=$1')) {
      const bot = state.bots.get(String(params[0]))
      return { rows: bot ? [bot] : [], rowCount: bot ? 1 : 0 }
    }
    if (text.includes('FROM mikka_workspaces w JOIN mikka_workspace_members m')) {
      const ws = state.workspaces.get(String(params[0]))
      const ok = ws && ws.members.has(String(params[1]))
      return { rows: ok ? [{ id: ws.id, kind: ws.kind }] : [], rowCount: ok ? 1 : 0 }
    }
    if (text.startsWith('SELECT id,scope,"ownerId" FROM workspace_environments')) {
      const env = state.environments.get(String(params[0]))
      const ok = env && env.workspaceId === String(params[1])
      return { rows: ok ? [env] : [], rowCount: ok ? 1 : 0 }
    }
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
    if (text.startsWith('UPDATE personal_mcp_servers SET revision=revision+1')) {
      const row = state.personalServers.get(String(params[0]))
      if (row) row.revision += 1
      return { rows: [], rowCount: row ? 1 : 0 }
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
      const entry = state.personalTools.get(String(params[0]))?.get(String(params[1]))
      return { rows: entry ? [{ enabled: entry.enabled }] : [], rowCount: entry ? 1 : 0 }
    }
    if (text.startsWith('UPDATE mcp_server_tools SET enabled=$3')) {
      const entry = state.personalTools.get(String(params[0]))?.get(String(params[1]))
      if (entry) entry.enabled = Boolean(params[2])
      return { rows: [], rowCount: entry ? 1 : 0 }
    }
    if (text.startsWith('INSERT INTO mcp_server_environments')) {
      state.envBindings.add(`${params[0]}:${params[1]}:${params[2]}`)
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('DELETE FROM mcp_server_environments')) {
      state.envBindings.delete(`${params[0]}:${params[1]}:${params[2]}`)
      return { rows: [], rowCount: 1 }
    }
    if (text.startsWith('SELECT id,name,enabled,environment_id FROM workspace_mcp_servers')) {
      const rows = [...state.workspaceServers.values()].filter(s => s.workspace_id === String(params[0]))
      return { rows, rowCount: rows.length }
    }
    if (text.startsWith('SELECT s.id,s.name,s.enabled,')) {
      const [userId, wsId, envId] = params as [string, string, string]
      const rows = [...state.personalServers.values()]
        .filter(s => s.user_id === userId)
        .map(s => ({ id: s.id, name: s.name, enabled: s.enabled, attached: state.envBindings.has(`${s.id}:${wsId}:${envId}`) }))
      return { rows, rowCount: rows.length }
    }
    if (text.startsWith('SELECT id,environment_id FROM workspace_mcp_servers WHERE id=$1 AND workspace_id=$2')) {
      const row = state.workspaceServers.get(String(params[0]))
      const ok = row && row.workspace_id === String(params[1])
      return { rows: ok ? [{ id: row.id, environment_id: row.environment_id }] : [], rowCount: ok ? 1 : 0 }
    }
    if (text.startsWith('UPDATE workspace_mcp_servers SET environment_id=$2')) {
      const row = state.workspaceServers.get(String(params[0]))
      if (row) { row.environment_id = (params[1] as string | null) ?? null; row.revision += 1 }
      return { rows: [], rowCount: row ? 1 : 0 }
    }
    throw new Error(`Unhandled SQL in test fake: ${text}`)
  }

  const client = { query, release: () => {} }
  return { query, connect: async () => client } as unknown as Pool
}

test('discoverTools paginates with timeout, normalizes schemas, preserves disabled toggles, and handles timeouts cleanly', async () => {
  const serverId = randomUUID()
  const state: FakeDbState = {
    personalServers: new Map([[serverId, { id: serverId, user_id: 'alice', name: 'Linear MCP', enabled: true, revision: 1 }]]),
    workspaceServers: new Map(),
    personalTools: new Map([[serverId, new Map([['search_issues', { enabled: false, description: 'old', available: true }]])]]),
    workspaceTools: new Map(),
    envBindings: new Set(),
    bots: new Map(),
    workspaces: new Map(),
    environments: new Map(),
  }
  const pool = makeFakePool(state)
  liveEvents.length = 0

  let simulateHang = false
  const service = new McpDiscoveryService(
    pool,
    {
      listMcp: async () => [{ id: serverId, name: 'Linear MCP', url: 'https://mcp.example.test', transport: 'http', enabled: true, revision: 1, authKind: 'header', createdAt: new Date().toISOString() }],
      mcpConnection: async () => ({
        id: serverId, name: 'Linear MCP', url: 'https://mcp.example.test', transport: 'http' as const,
        enabled: true, revision: 1, authKind: 'header' as const, createdAt: new Date().toISOString(),
        headers: { Authorization: 'Bearer super-secret-token' },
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

  const result = await service.discoverTools('alice', serverId, { scope: 'personal', timeoutMs: 5_000 })
  assert.equal(result.status, 'connected')
  assert.equal(result.tools.length, 2)
  assert.equal(result.tools[0]!.name, 'search_issues')
  assert.equal(result.tools[0]!.enabled, false, 'keeps user disabled toggle across re-discovery')
  assert.ok(!result.tools[0]!.description.includes('super-secret-token'), 'redacts secret headers from tool descriptions')
  assert.equal(result.tools[1]!.name, 'create_comment')
  assert.equal(result.tools[1]!.enabled, true)

  // Batch per-tool enable/disable + optimistic concurrency check
  const toggled = await service.setTools('alice', serverId, {
    scope: 'personal',
    tools: [
      { name: 'search_issues', enabled: true, expectedEnabled: false },
      { name: 'create_comment', enabled: false, expectedEnabled: true },
    ],
  })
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

  // Timeout failure returns check_failed cleanly without throwing unhandled error
  simulateHang = true
  const timedOut = await service.discoverTools('alice', serverId, { scope: 'personal', timeoutMs: 1_000 })
  assert.equal(timedOut.status, 'check_failed')
  assert.equal(timedOut.tools.length, 0)
  assert.ok(timedOut.failureReason)
})

test('security denial (2026-11-27-1700): Personal MCP can NEVER attach to another user or shared workspace Bot', async () => {
  const aliceMcp = randomUUID()
  const bobMcp = randomUUID()
  const teamMcp = randomUUID()
  const personalWs = randomUUID()
  const teamWs = randomUUID()
  const alicePersonalEnv = randomUUID()
  const teamSharedEnv = randomUUID()
  const alicePersonalBot = randomUUID()
  const aliceTeamBot = randomUUID()
  const bobTeamBot = randomUUID()
  const ownerlessTeamBot = randomUUID()

  const state: FakeDbState = {
    personalServers: new Map([
      [aliceMcp, { id: aliceMcp, user_id: 'alice', name: 'Alice Private MCP', enabled: true, revision: 1 }],
      [bobMcp, { id: bobMcp, user_id: 'bob', name: 'Bob Private MCP', enabled: true, revision: 1 }],
    ]),
    workspaceServers: new Map([
      [teamMcp, { id: teamMcp, workspace_id: teamWs, name: 'Team Shared MCP', enabled: true, revision: 1, environment_id: null }],
    ]),
    personalTools: new Map(),
    workspaceTools: new Map(),
    envBindings: new Set(),
    bots: new Map([
      [alicePersonalBot, { id: alicePersonalBot, ownerId: 'alice', workspaceId: personalWs, environmentId: alicePersonalEnv }],
      [aliceTeamBot, { id: aliceTeamBot, ownerId: 'alice', workspaceId: teamWs, environmentId: teamSharedEnv }],
      [bobTeamBot, { id: bobTeamBot, ownerId: 'bob', workspaceId: teamWs, environmentId: teamSharedEnv }],
      [ownerlessTeamBot, { id: ownerlessTeamBot, ownerId: null, workspaceId: teamWs, environmentId: teamSharedEnv }],
    ]),
    workspaces: new Map([
      [personalWs, { id: personalWs, kind: 'personal', members: new Set(['alice']) }],
      [teamWs, { id: teamWs, kind: 'team', members: new Set(['alice', 'bob']) }],
    ]),
    environments: new Map([
      [alicePersonalEnv, { id: alicePersonalEnv, workspaceId: personalWs, scope: 'personal', ownerId: 'alice' }],
      [teamSharedEnv, { id: teamSharedEnv, workspaceId: teamWs, scope: 'workspace', ownerId: null }],
    ]),
  }
  const pool = makeFakePool(state)
  const service = new McpDiscoveryService(
    pool,
    { listMcp: async () => [], mcpConnection: async () => { throw new Error('unused') }, membership: pool },
    { member: async () => ({ kind: 'team' as const }), detail: async () => { throw new Error('unused') }, connection: async () => { throw new Error('unused') } },
    {},
    async botId => state.bots.get(botId) ?? null,
  )

  // 1. Cross-user Personal MCP attachment to Bob's Bot -> 403 personalMcpCannotShare
  await assert.rejects(
    service.setBotMcpAttachment('alice', bobTeamBot, { serverId: aliceMcp, scope: 'personal', attached: true }),
    (err: unknown) => err instanceof PluginError && err.code === 'personalMcpCannotShare' && err.status === 403,
  )
  // 2. Personal MCP attachment to Alice's own Bot inside a shared team workspace -> 403 personalMcpCannotShare
  await assert.rejects(
    service.setBotMcpAttachment('alice', aliceTeamBot, { serverId: aliceMcp, scope: 'personal', attached: true }),
    (err: unknown) => err instanceof PluginError && err.code === 'personalMcpCannotShare' && err.status === 403,
  )
  // 3. Personal MCP attachment to an ownerless shared Bot -> 403 personalMcpCannotShare
  await assert.rejects(
    service.setBotMcpAttachment('alice', ownerlessTeamBot, { serverId: aliceMcp, scope: 'personal', attached: true }),
    (err: unknown) => err instanceof PluginError && err.code === 'personalMcpCannotShare' && err.status === 403,
  )
  // 4. Alice referencing Bob's Personal MCP -> 404 mcpNotFound (never leaks existence)
  await assert.rejects(
    service.setBotMcpAttachment('alice', alicePersonalBot, { serverId: bobMcp, scope: 'personal', attached: true }),
    (err: unknown) => err instanceof PluginError && err.code === 'mcpNotFound' && err.status === 404,
  )
  // 5. Non-member Carol cannot attach workspace MCP -> 403 workspaceAccessDenied
  await assert.rejects(
    service.setBotMcpAttachment('carol', aliceTeamBot, { serverId: teamMcp, scope: 'workspace', attached: true }),
    (err: unknown) => err instanceof PluginError && err.code === 'workspaceAccessDenied' && err.status === 403,
  )

  // 6. Positive: Alice attaches her Personal MCP to her own Personal-workspace Bot -> succeeds & lists cleanly
  const attached = await service.setBotMcpAttachment('alice', alicePersonalBot, { serverId: aliceMcp, scope: 'personal', attached: true })
  assert.deepEqual(attached, { botId: alicePersonalBot, serverId: aliceMcp, scope: 'personal', attached: true })
  const listedPersonal = await service.listBotMcp('alice', alicePersonalBot)
  assert.deepEqual(listedPersonal.servers, [{ serverId: aliceMcp, name: 'Alice Private MCP', scope: 'personal', enabled: true, attached: true }])

  // 7. Team Bot listing NEVER exposes Personal MCP servers
  const listedTeam = await service.listBotMcp('alice', aliceTeamBot)
  assert.equal(listedTeam.servers.some(s => s.scope === 'personal'), false)
  assert.equal(listedTeam.servers.length, 1)
  assert.equal(listedTeam.servers[0]!.serverId, teamMcp)

  // 8. Active team member attaches Workspace MCP to team Bot -> succeeds
  const teamAttached = await service.setBotMcpAttachment('alice', aliceTeamBot, { serverId: teamMcp, scope: 'workspace', attached: true })
  assert.deepEqual(teamAttached, { botId: aliceTeamBot, serverId: teamMcp, scope: 'workspace', attached: true })
  assert.equal(state.workspaceServers.get(teamMcp)?.environment_id, teamSharedEnv)

  // 9. Detach personal MCP cleanly removes binding
  await service.setBotMcpAttachment('alice', alicePersonalBot, { serverId: aliceMcp, scope: 'personal', attached: false })
  assert.equal(state.envBindings.size, 0)
})

test('MCP discovery, per-tool toggle, and per-Bot MCP HTTP routes enforce Stripe contract, auth, and origin checks', async () => {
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
      listBotMcp: async (...args: unknown[]) => {
        discoveryCalls.push(['listBotMcp', ...args])
        return { botId: args[1], workspaceId: randomUUID(), environmentId: null, servers: [] }
      },
      setBotMcpAttachment: async (...args: unknown[]) => {
        discoveryCalls.push(['setBotMcpAttachment', ...args])
        return { botId: args[1], serverId: (args[2] as { serverId: string }).serverId, scope: 'workspace', attached: true }
      },
    },
  })

  const discoverRoute = await import('../../app/api/integrations/mcp/[id]/discover/route')
  const toolsRoute = await import('../../app/api/integrations/mcp/[id]/tools/route')
  const botMcpRoute = await import('../../app/api/bots/[botId]/mcp/route')

  const serverId = randomUUID()
  const botId = randomUUID()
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

  // Unauthenticated rejected with 401
  sessionUser = null
  assert.equal((await discoverRoute.POST(makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', {}), { params: Promise.resolve({ id: serverId }) })).status, 401)
  assert.equal((await botMcpRoute.GET(makeReq(`/api/bots/${botId}/mcp`, 'GET'), { params: Promise.resolve({ botId }) })).status, 401)

  // Cross-origin mutation rejected with 403
  sessionUser = 'alice'
  assert.equal((await discoverRoute.POST(makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', {}, 'https://evil.test'), { params: Promise.resolve({ id: serverId }) })).status, 403)
  assert.equal((await botMcpRoute.PUT(makeReq(`/api/bots/${botId}/mcp`, 'PUT', { serverId, scope: 'personal', attached: true }, 'https://evil.test'), { params: Promise.resolve({ botId }) })).status, 403)

  // Invalid UUID path rejected with 400 Stripe error
  const badUuid = await discoverRoute.POST(makeReq('/api/integrations/mcp/not-a-uuid/discover', 'POST', {}), { params: Promise.resolve({ id: 'not-a-uuid' }) })
  assert.equal(badUuid.status, 400)
  assert.ok(badUuid.headers.get('X-Request-Id'))

  // Valid requests succeed with Stripe headers echoed
  const okDiscover = await discoverRoute.POST(
    makeReq(`/api/integrations/mcp/${serverId}/discover`, 'POST', { scope: 'personal', timeoutMs: 8_000 }),
    { params: Promise.resolve({ id: serverId }) },
  )
  assert.equal(okDiscover.status, 200)
  assert.ok(okDiscover.headers.get('X-Request-Id'))
  assert.equal(okDiscover.headers.get('Idempotency-Key'), 'idem-key-1234')

  const okTools = await toolsRoute.PATCH(
    makeReq(`/api/integrations/mcp/${serverId}/tools`, 'PATCH', { scope: 'personal', tools: [{ name: 'search', enabled: false }] }),
    { params: Promise.resolve({ id: serverId }) },
  )
  assert.equal(okTools.status, 200)

  const okBot = await botMcpRoute.PUT(
    makeReq(`/api/bots/${botId}/mcp`, 'PUT', { serverId, scope: 'workspace', attached: true }),
    { params: Promise.resolve({ botId }) },
  )
  assert.equal(okBot.status, 200)
  assert.equal(discoveryCalls.length, 3)
})
