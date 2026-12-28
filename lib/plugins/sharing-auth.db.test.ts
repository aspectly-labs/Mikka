import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

// Exercise the active, side-effect-free endpoint used by the production auth probe.
test('only a human member can read the organization MCP listing; it cannot grant a personal connection', { skip: !dbUrl, timeout: 60_000 }, async t => {
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const owner = await seedUser(pool, 'mcp-human-owner'), peer = await seedUser(pool, 'mcp-human-peer')
  const home = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const team = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: peer, role: 'member' }])
  const nativeToken = randomBytes(32).toString('base64url')
  mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) } })
  mock.module('@/lib/auth', { namedExports: {
    MOBILE_APP_ORIGIN: 'mikka://',
    auth: { api: { getSession: async ({ headers }: { headers: Headers }) => headers.get('cookie') === 'human-fixture' || headers.get('authorization') === `Bearer ${nativeToken}` ? {
      user: { id: owner, name: 'Fixture', email: `${owner}@example.invalid`, image: null }, session: { id: 'synthetic-human-session' },
    } : null } },
  } })
  const { createLegacyPersonalAccessToken } = await import('../tokens/store')
  const token = await createLegacyPersonalAccessToken(owner, home.id, { name: 'Confined fixture token' })
  const { personalPlugins, workspaceMcp } = await import('./runtime')
  const server = await personalPlugins.createMcp(owner, { name: 'Private fixture', url: 'https://mcp.example.invalid/', transport: 'http', enabled: true })
  const route = await import('../../app/api/workspaces/[workspaceId]/mcp-servers/route')
  const call = (headers: Record<string, string>) => route.GET(new Request('http://127.0.0.1/api/workspaces/' + team.id + '/mcp-servers', { headers }), { params: Promise.resolve({ workspaceId: team.id }) })
  t.after(async () => {
    mock.restoreAll()
    await pool.query('DELETE FROM personal_mcp_servers WHERE id=$1', [server.id])
    const [{ pool: appPool }, { workspacePool }] = await Promise.all([import('../db'), import('../workspace-db')])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  for (const headers of [{ authorization: 'Bearer ' + token.token }, { authorization: 'Bearer mkp_' + 'x'.repeat(43), cookie: 'human-fixture' }]) {
    assert.ok([401, 403].includes((await call(headers as Record<string, string>)).status))
  }
  for (const headers of [{ cookie: 'human-fixture' }, { authorization: 'Bearer ' + nativeToken }] as Record<string, string>[]) {
    const response = await call(headers)
    assert.equal(response.status, 200)
    const page = await response.json()
    assert.equal(page.workspaceId, team.id)
    assert.deepEqual(page.servers, [])
  }
  assert.deepEqual((await workspaceMcp.freeze(peer, team.id)).servers, [])
})
