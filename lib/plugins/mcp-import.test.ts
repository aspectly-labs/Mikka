import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { PluginError } from './contracts'

let sessionUser: string | null = 'alice'
const createdPersonal: unknown[] = []
const createdWorkspace: unknown[] = []

mock.module('../api-auth.ts', {
  namedExports: {
    getApiSession: async () => (sessionUser ? { user: { id: sessionUser }, session: { id: 'sess-1' } } : null),
  },
})
const personalWorkspaceId = randomUUID()

mock.module('./runtime.ts', {
  namedExports: {
    personalPlugins: {
      listMcp: async () => [{ id: randomUUID(), name: 'ExistingServer', url: 'https://existing.example', transport: 'http', enabled: true, revision: 1, authKind: 'none', createdAt: new Date().toISOString() }],
      createMcp: async (_userId: string, input: { name: string; transport: 'http' | 'sse' | 'stdio' }) => {
        createdPersonal.push(input)
        return { id: randomUUID(), name: input.name, transport: input.transport, authKind: 'header' }
      },
    },
    workspaceMcpServers: {
      list: async (userId: string, workspaceId: string) => {
        if (userId !== 'alice') throw new PluginError('workspaceAccessDenied', 403)
        if (workspaceId === personalWorkspaceId) {
          return { workspaceId, workspaceKind: 'personal' as const, canAdd: false, servers: [], count: 0 }
        }
        return { workspaceId, workspaceKind: 'team' as const, canAdd: true, servers: [{ id: randomUUID(), name: 'TeamDocs', serverKey: 'team-docs' }], count: 1 }
      },
      create: async (_userId: string, _workspaceId: string, input: { name: string; transport: 'http' | 'sse' }) => {
        createdWorkspace.push(input)
        return { id: randomUUID(), name: input.name, serverKey: input.name.toLowerCase(), transport: input.transport, authKind: 'header' }
      },
    },
  },
})

const personalImportRoute = await import('../../app/api/integrations/mcp/import/route')
const workspaceImportRoute = await import('../../app/api/workspaces/[workspaceId]/mcp-servers/import/route')

function makeReq(path: string, body: unknown, origin = 'https://mikka.test') {
  return new Request(`https://mikka.test${path}`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      cookie: 'better-auth.session_token=fixture-session',
      'Idempotency-Key': 'mcp-import-idem-1',
    },
    body: JSON.stringify(body),
  })
}

test('imports reject legacy environment bindings instead of silently widening their scope', async () => {
  const workspaceId = randomUUID()
  const payload = { mcpServers: { docs: { url: 'https://docs.example.com', environmentId: randomUUID() } } }
  assert.equal((await personalImportRoute.POST(makeReq('/api/integrations/mcp/import', payload))).status, 400)
  assert.equal((await workspaceImportRoute.POST(makeReq(`/api/workspaces/${workspaceId}/mcp-servers/import`, payload),
    { params: Promise.resolve({ workspaceId }) })).status, 400)
})

test('Personal .mcp.json import parses http/streamable-http/sse/stdio (with cwd), skips duplicates, rejects SSRF/query-secret URLs, and never echoes credentials', async () => {
  sessionUser = null
  assert.equal((await personalImportRoute.POST(makeReq('/api/integrations/mcp/import', { mcpServers: { a: { url: 'https://a.example' } } }))).status, 401)

  sessionUser = 'alice'
  assert.equal((await personalImportRoute.POST(makeReq('/api/integrations/mcp/import', { mcpServers: { a: { url: 'https://a.example' } } }, 'https://evil.test'))).status, 403)

  createdPersonal.length = 0
  const secretToken = 'mcp-secret-bearer-token-999'
  const envSecret = 'stdio-env-secret-888'
  const payload = {
    mcpServers: {
      ExistingServer: { url: 'https://existing.example' },
      Linear: { type: 'streamable-http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: `Bearer ${secretToken}` } },
      Sentry: { type: 'sse', url: 'https://mcp.sentry.dev/sse' },
      LocalFS: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], cwd: '/workspace', env: { API_TOKEN: envSecret } },
      BadQuerySecret: { url: 'https://mcp.example/mcp?api_key=leak' },
      BadLoopback: { url: 'http://127.0.0.1:9000/mcp' },
    },
  }

  // Dry run validates without creating
  const dryRes = await personalImportRoute.POST(makeReq('/api/integrations/mcp/import', { ...payload, dryRun: true }))
  assert.equal(dryRes.status, 200)
  assert.equal(createdPersonal.length, 0)
  const dryBody = await dryRes.json()
  assert.equal(dryBody.dryRun, true)
  assert.equal(dryBody.importedCount, 3)
  assert.equal(dryBody.skippedCount, 1)
  assert.equal(dryBody.rejectedCount, 2)

  // Real import creates valid entries and echoes zero secrets
  const res = await personalImportRoute.POST(makeReq('/api/integrations/mcp/import', payload))
  assert.equal(res.status, 200)
  assert.ok(res.headers.get('X-Request-Id'))
  assert.equal(res.headers.get('Idempotency-Key'), 'mcp-import-idem-1')
  const rawText = await res.text()
  assert.equal(rawText.includes(secretToken), false, 'header secret must never be echoed back')
  assert.equal(rawText.includes(envSecret), false, 'stdio env secret must never be echoed back')
  const body = JSON.parse(rawText)
  assert.equal(body.importedCount, 3)
  assert.equal(body.skippedCount, 1)
  assert.equal(body.rejectedCount, 2)
  assert.equal(createdPersonal.length, 3)
})

test('Workspace .mcp.json import enforces team workspace 403 (dryRun true/false), UUID/membership, rejects stdio entries, and skips existing server keys', async () => {
  const workspaceId = randomUUID()
  sessionUser = 'alice'
  createdWorkspace.length = 0

  const badId = await workspaceImportRoute.POST(
    makeReq('/api/workspaces/not-a-uuid/mcp-servers/import', { mcpServers: { docs: { url: 'https://docs.github.dev/mcp' } } }),
    { params: Promise.resolve({ workspaceId: 'not-a-uuid' }) },
  )
  assert.equal(badId.status, 400)

  // Personal workspace must be rejected with 403 on both dryRun: true and dryRun: false
  const personalDry = await workspaceImportRoute.POST(
    makeReq(`/api/workspaces/${personalWorkspaceId}/mcp-servers/import`, { dryRun: true, mcpServers: { docs: { url: 'https://docs.github.dev/mcp' } } }),
    { params: Promise.resolve({ workspaceId: personalWorkspaceId }) },
  )
  assert.equal(personalDry.status, 403)
  const personalWrite = await workspaceImportRoute.POST(
    makeReq(`/api/workspaces/${personalWorkspaceId}/mcp-servers/import`, { dryRun: false, mcpServers: { docs: { url: 'https://docs.github.dev/mcp' } } }),
    { params: Promise.resolve({ workspaceId: personalWorkspaceId }) },
  )
  assert.equal(personalWrite.status, 403)

  sessionUser = 'outsider'
  const denied = await workspaceImportRoute.POST(
    makeReq(`/api/workspaces/${workspaceId}/mcp-servers/import`, { mcpServers: { docs: { url: 'https://docs.github.dev/mcp' } } }),
    { params: Promise.resolve({ workspaceId }) },
  )
  assert.equal(denied.status, 403)

  sessionUser = 'alice'
  const res = await workspaceImportRoute.POST(
    makeReq(`/api/workspaces/${workspaceId}/mcp-servers/import`, {
      mcpServers: {
        'Team Docs': { url: 'https://docs.github.dev/mcp' },
        GitHub: { type: 'streamable-http', url: 'https://mcp.github.dev/mcp', headers: { Authorization: 'Bearer ws-secret-1' } },
        LocalStdio: { command: 'npx', args: ['-y', 'server'] },
      },
    }),
    { params: Promise.resolve({ workspaceId }) },
  )
  assert.equal(res.status, 200)
  const raw = await res.text()
  assert.equal(raw.includes('ws-secret-1'), false)
  const body = JSON.parse(raw)
  assert.equal(body.importedCount, 1)
  assert.equal(body.skippedCount, 1)
  assert.equal(body.rejectedCount, 1)
  assert.deepEqual(body.rejected, [{ name: 'LocalStdio', reason: 'stdioNotAllowedInWorkspace' }])
  assert.equal(createdWorkspace.length, 1)
})
