import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { before, mock, test } from 'node:test'
import type { Pool } from 'pg'
import { RouteRequest, RouteResponse } from '@/lib/server-runtime/server'
import { createMcpSchema, createWorkspaceMcpSchema } from './contracts'

const ownerEvents: string[] = []
const workspaceEvents: { workspaceId: string; kinds: readonly string[] }[] = []

const stub = (rel: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(rel, import.meta.url).href, { namedExports })

stub('../live/lists.ts', {
  ownerIntegrationSettingsChanged: async (_executor: object, ownerId: string) => { ownerEvents.push(ownerId) },
  workspaceListChanged: async (_executor: object, workspaceId: string, kinds: readonly string[]) => {
    workspaceEvents.push({ workspaceId, kinds })
  },
})

mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest, RouteResponse, after: () => {} } })
stub('../api-auth.ts', { getApiSession: async () => ({ user: { id: 'live-owner' } }) })
stub('../auth.ts', {
  auth: { api: { getSession: async () => ({ user: { id: 'live-owner' } }) } },
  authBaseURL: 'https://example.test',
})
stub('../issue-access.ts', { requireUser: async () => ({ id: 'live-owner' }) })
stub('../composio-config.ts', { isComposioCallbackVerifierConfigured: () => true })
stub('../composio-pagination.ts', {
  listComposioPages: async () => [{ id: 'acct_1', toolkit: { slug: 'gmail' }, status: 'ACTIVE' }],
})
stub('../composio-account-store.ts', {
  chooseComposioDefault: async () => {},
  listComposioAccountRecords: async () => [],
  noteComposioEmailAttempt: async () => {},
  saveComposioAccountEmail: async () => {},
})
stub('../composio-connect.ts', {
  followUpComposioConnect: async () => true,
  backfillComposioEmails: async () => [],
})
stub('../composio-connect-intent.ts', { composioConnectIntentByLink: async () => null })
stub('../suggestions/sources.ts', { bootstrapSuggestions: async () => {} })
stub('./catalog.ts', {
  composioToolkitLister: () => async () => ({ items: [] }),
  composioToolkitRetriever: () => async () => ({}),
  assertCatalogToolkit: async () => {},
})
stub('../composio.ts', {
  getComposio: () => ({
    create: async () => ({ authorize: async () => ({ id: 'link_1', redirectUrl: 'https://connect.composio.dev/link_1' }) }),
    connectedAccounts: {
      list: async () => ({ items: [{ id: 'acct_1', toolkit: { slug: 'gmail' }, status: 'ACTIVE' }] }),
      enable: async () => {},
      disable: async () => {},
      completeAuth: async () => ({ connectedAccountId: 'acct_new' }),
    },
  }),
  readComposioAccountEmail: async () => null,
  renameComposioAccount: async () => {},
  retireComposioAccount: async () => {},
})

let telegramOps = 0
const fakeTx = {
  delete: () => ({ where: async () => { telegramOps += 1 } }),
}
stub('../db/index.ts', {
  pool: {},
  db: {
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => { telegramOps += 1 } }) }),
    transaction: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
  },
})

let PersonalPluginStore: typeof import('./store').PersonalPluginStore
let WorkspaceMcpServers: typeof import('./workspace-servers').WorkspaceMcpServers
let composioRoute: typeof import('../../app/api/integrations/composio/route')
let composioCallbackRoute: typeof import('../../app/api/integrations/composio/callback/route')
let telegramActions: typeof import('../../app/actions/telegram')

before(async () => {
  ;[
    { PersonalPluginStore },
    { WorkspaceMcpServers },
    composioRoute,
    composioCallbackRoute,
    telegramActions,
  ] = await Promise.all([
    import('./store'),
    import('./workspace-servers'),
    import('../../app/api/integrations/composio/route'),
    import('../../app/api/integrations/composio/callback/route'),
    import('../../app/actions/telegram'),
  ])
})

function fakePool(handler: (sql: string, params?: unknown[]) => { rows?: unknown[]; rowCount?: number }) {
  const query = async (sql: string, params?: unknown[]) => {
    const res = handler(sql, params)
    return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows?.length ?? 0) }
  }
  const client = { query, release: () => {} }
  return { query, connect: async () => client } as unknown as Pool
}

test('PersonalPluginStore emits ownerIntegrationSettingsChanged on MCP CRUD and skips no-op disconnect retries', async () => {
  ownerEvents.length = 0
  const env = { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') }
  const id = randomUUID()
  const baseRow = {
    id, name: 'Docs', url: 'https://mcp.acme.dev/rpc', transport: 'http', enabled: true, revision: 1,
    auth_header: null, ciphertext: null, iv: null, key_version: null, created_at: new Date(), oauth_enabled: false,
  }
  const pool = fakePool(sql => {
    if (sql.includes('INSERT INTO personal_mcp_servers')) return { rows: [baseRow], rowCount: 1 }
    if (sql.includes('SELECT id,name,url') && sql.includes('FOR UPDATE')) return { rows: [baseRow], rowCount: 1 }
    if (sql.includes('UPDATE personal_mcp_servers')) return { rows: [{ ...baseRow, name: 'Updated', revision: 2 }], rowCount: 1 }
    if (sql.includes('DELETE FROM personal_mcp_servers')) return { rows: [], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  })

  const store = new PersonalPluginStore(pool, env)
  await store.createMcp('live-owner', createMcpSchema.parse({ name: 'Docs', url: 'https://mcp.acme.dev/rpc' }))
  // No-op credential disconnect retry must not emit a redundant push.
  await store.updateMcp('live-owner', { id, auth: null })
  await store.updateMcp('live-owner', { id, name: 'Updated' })
  await store.deleteMcp('live-owner', id)

  assert.deepEqual(ownerEvents, ['live-owner', 'live-owner', 'live-owner'])
})

test('WorkspaceMcpServers emits workspace_settings invalidation on workspace MCP CRUD, disconnect, and tool toggle', async () => {
  workspaceEvents.length = 0
  const env = { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') }
  const workspaceId = randomUUID()
  const serverId = randomUUID()
  const row = {
    id: serverId, workspace_id: workspaceId, server_key: 'docs', name: 'Docs', url: 'https://mcp.acme.dev/rpc',
    transport: 'http', environment_id: null, connection_mode: 'shared', auth_kind: 'none', enabled: true, revision: 1,
    auth_header: null, ciphertext: null, iv: null, key_version: null, connection_status: 'connected',
    last_checked_at: null, check_failure: null, created_by: 'live-owner', created_at: new Date(), updated_at: new Date(),
  }
  const pool = fakePool(sql => {
    if (sql.includes('FROM mikka_workspaces')) return { rows: [{ kind: 'team' }], rowCount: 1 }
    if (sql.includes('SELECT server_key FROM workspace_mcp_servers')) return { rows: [], rowCount: 0 }
    if (sql.includes('FROM workspace_mcp_servers WHERE id=$1')) return { rows: [row], rowCount: 1 }
    if (sql.includes('FROM workspace_mcp_server_tools WHERE server_id=$1 AND tool_name=$2')) return { rows: [{ enabled: true }], rowCount: 1 }
    return { rows: [], rowCount: 1 }
  })

  const servers = new WorkspaceMcpServers(pool, env, pool)
  await servers.create('live-owner', workspaceId, createWorkspaceMcpSchema.parse({ name: 'Docs', url: 'https://mcp.acme.dev/rpc' }))
  await servers.update('live-owner', workspaceId, serverId, { name: 'Team Docs' })
  await servers.setTool('live-owner', workspaceId, serverId, 'search', false)
  await servers.disconnect('live-owner', workspaceId, serverId)
  await servers.remove('live-owner', workspaceId, serverId)

  assert.equal(workspaceEvents.length, 5)
  for (const event of workspaceEvents) {
    assert.deepEqual(event, { workspaceId, kinds: ['workspace_settings'] })
  }
})

test('Composio routes and Telegram actions emit ownerIntegrationSettingsChanged on connect, callback, update, and disconnect', async () => {
  ownerEvents.length = 0
  const headers = { cookie: 'session=synthetic', origin: 'https://example.test', 'Content-Type': 'application/json' }

  const post = await composioRoute.POST(new Request('https://example.test/api/integrations/composio', {
    method: 'POST', headers, body: JSON.stringify({ toolkit: 'gmail' }),
  }) as never)
  assert.equal(post.status, 200)

  const patch = await composioRoute.PATCH(new Request('https://example.test/api/integrations/composio', {
    method: 'PATCH', headers, body: JSON.stringify({ accountId: 'acct_1', enabled: false }),
  }) as never)
  assert.equal(patch.status, 204)

  const del = await composioRoute.DELETE(new Request('https://example.test/api/integrations/composio', {
    method: 'DELETE', headers, body: JSON.stringify({ accountId: 'acct_1' }),
  }) as never)
  assert.equal(del.status, 204)

  const flow = Buffer.from(JSON.stringify({ link: 'acct_new', returnTo: '/?settings=integrations' })).toString('base64url')
  const cb = await composioCallbackRoute.GET(new RouteRequest('https://example.test/api/integrations/composio/callback?session_uri=synthetic', {
    headers: { cookie: `mikka_composio_flow=${flow}` },
  }))
  assert.equal(cb.status, 307)

  const prevEnv = {
    TELEGRAM_BOT_USERNAME: process.env.TELEGRAM_BOT_USERNAME,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET_TOKEN: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
  }
  Object.assign(process.env, {
    TELEGRAM_BOT_USERNAME: 'mikka_test_bot',
    TELEGRAM_BOT_TOKEN: 'synthetic-token',
    TELEGRAM_WEBHOOK_SECRET_TOKEN: 'synthetic-secret',
  })
  try {
    const link = await telegramActions.createTelegramConnectLink()
    assert.ok('link' in link)
    const disconnected = await telegramActions.disconnectTelegram()
    assert.deepEqual(disconnected, { success: true })
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  assert.equal(telegramOps >= 4, true)
  assert.deepEqual(ownerEvents, ['live-owner', 'live-owner', 'live-owner', 'live-owner', 'live-owner', 'live-owner'])
})
