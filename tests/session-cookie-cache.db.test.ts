import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool, type PoolClient } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// Real Better Auth with Mikka's session settings on a disposable PostgreSQL.
const dbUrl = disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined
if (process.env.REQUIRE_DB === '1' && !dbUrl) throw new Error('Session cookie cache DB test requires a loopback *_e2e database')

test('a session read uses the 5-minute cookie cache; money, permission and credential writes read it from the database', { skip: !dbUrl }, async t => {
  const database = new Pool({ connectionString: dbUrl, max: 10 })
  // Every statement Better Auth sends: each goes through a checked-out client.
  let statements = 0
  const query = database.query.bind(database)
  const counted = new WeakSet<PoolClient>()
  const count = (client: PoolClient) => {
    if (counted.has(client)) return client
    counted.add(client)
    const clientQuery = client.query.bind(client)
    client.query = ((...args: Parameters<typeof clientQuery>) => { statements++; return clientQuery(...args) }) as typeof client.query
    return client
  }
  const connect = database.connect.bind(database)
  // pg's own pool.query checks a client out through connect(callback): keep that form working.
  database.connect = ((callback?: (error: Error | undefined, client: PoolClient | undefined, done: () => void) => void) => callback
    ? connect((error, client, done) => callback(error, client ? count(client) : client, done))
    : connect().then(count)) as typeof database.connect
  const [{ betterAuth }, { mikkaCookies }, fresh] = await Promise.all([import('better-auth'), import('../lib/auth-cookies'), import('../lib/fresh-session')])
  assert.equal(fresh.SESSION_OPTIONS.cookieCache.maxAge, 300)
  const origin = 'http://localhost:3188', password = `fixture-${randomBytes(20).toString('hex')}`, email = `cookie-cache-${randomUUID()}@example.invalid`
  const make = (maxAge: number) => {
    const auth = betterAuth({ baseURL: origin, basePath: '/mikka/api/auth', database, secret: randomBytes(32).toString('hex'),
      emailAndPassword: { enabled: true }, trustedOrigins: [origin], logger: { disabled: true }, plugins: [mikkaCookies()],
      session: { ...fresh.SESSION_OPTIONS, cookieCache: { ...fresh.SESSION_OPTIONS.cookieCache, maxAge } } })
    const readSession = auth.api.getSession
    fresh.readFreshSessionsInScope(auth.api)
    return { auth, readSession }
  }
  const { auth, readSession } = make(fresh.SESSION_OPTIONS.cookieCache.maxAge)
  const created = await auth.api.signUpEmail({ body: { name: 'Cookie Cache Fixture', email, password } })
  t.after(async () => { await query('DELETE FROM "user" WHERE id=$1', [created.user.id]); await database.end() })
  const signIn = async (instance: typeof auth) => {
    const response = await instance.handler(new Request(`${origin}/mikka/api/auth/sign-in/email`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }))
    assert.equal(response.status, 200)
    return new Headers({ cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') })
  }
  const read = async (instance: typeof auth, headers: Headers, query?: { disableCookieCache: boolean }) => {
    const before = statements
    const session = await instance.api.getSession({ headers, ...(query ? { query } : {}) }) as { user: { id: string } } | null
    return { userId: session?.user.id ?? null, statements: statements - before }
  }

  const headers = await signIn(auth)
  const cached = await read(auth, headers)
  const freshRead = await read(auth, headers, { disableCookieCache: true })
  t.diagnostic(JSON.stringify({ cachedReadStatements: cached.statements, databaseReadStatements: freshRead.statements }))
  assert.deepEqual(cached, { userId: created.user.id, statements: 0 })
  assert.deepEqual(freshRead, { userId: created.user.id, statements: 2 }, 'a database read is the session and the user')

  // Inside withFreshSession every read goes to the database, even with a valid cache cookie.
  assert.deepEqual(await fresh.withFreshSession(() => read(auth, headers)), freshRead)
  const { defineRoute } = await import('../lib/primitives/define-route')
  const route = defineRoute(
    { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
    async ({ request }) => Response.json(await read(auth, request.headers)),
  )
  const request = new Request(origin, { headers })
  assert.deepEqual(await (await route(request)).json(), freshRead)

  // A revoked session: a cached read still sees it until the cache expires (the accepted 5 minutes); a fresh read does not.
  await query('DELETE FROM session WHERE "userId"=$1', [created.user.id])
  assert.deepEqual(await read(auth, headers), cached, 'the route must not force later reads to query the database')
  const revoked = await fresh.withFreshSession(() => read(auth, headers))
  assert.equal(revoked.userId, null)
  assert.ok(revoked.statements > 0)
  assert.deepEqual(await (await route(request)).json(), revoked)

  const cachedIdentity = await auth.api.getSession({ headers })
  assert.equal(cachedIdentity?.user.id, created.user.id)

  // Exercise the same registered handlers in both authenticated request scopes.
  // A stale proof must be replaced before a write can observe the signed-in user.
  const [{ desktopActions }, { withBrowserSession }, { withDesktopReadSession }, { createRequestScope, runRequestScope }] = await Promise.all([
    import('../lib/desktop-rpc/registry'), import('../lib/browser-rpc/session'), import('../lib/desktop-rpc/session'), import('../apps/api/src/context'),
  ])
  // The non-renewing account deletion check goes directly to Better Auth.
  t.mock.method((await import('../lib/auth')).auth.api, 'getSession', auth.api.getSession)
  const id = randomUUID(), apiKey = 'fixture-only', provider = { provider: 'openai', apiKey }
  const secret = { name: 'EXAMPLE', value: 'fixture', kind: 'env' }
  const batch = { text: 'EXAMPLE=fixture', masked: true, onConflict: 'skip' }
  const writes = {
    'account.changePassword': [{ currentPassword: password, newPassword: password + '2' }],
    'account.setPassword': [{ newPassword: password }], 'account.revokeSession': [id],
    'account.revokeOtherSessions': [], 'account.requestDataExport': [], 'account.deleteAccount': [{ email }],
    'agents.createDeviceToken': [{ name: 'fixture' }], 'app-policy.updateAppPolicy': [{ app: 'gmail', access: 'deny' }, id],
    'billing.openBillingPortal': [origin, id], 'billing.startPlanCheckout': [origin, id],
    'billing.startPointsPurchase': [id, 10], 'billing.startChatPointsPurchase': [10, null], 'billing.startCardVerification': [id],
    'model-api-keys.createApiKey': [provider, id], 'model-api-keys.updateApiKey': [id, { name: 'fixture' }, id],
    'model-api-keys.deleteApiKey': [id, id], 'model-api-keys.refetchApiKeyModels': [id, id],
    'model-api-keys.updateApiKeyFeatures': [id, {}, id], 'model-api-keys.updateApiKeyWebSearch': [true, id],
    'model-api-keys.testApiKey': [provider, id], 'model-api-keys.detectProtocol': [{ baseUrl: origin, apiKey }, id],
    'teams.changeTeamMember': [{ teamId: id, action: 'join' }], 'teams.deleteTeam': [id, 'fixture'],
    'teams.archiveTeam': [id], 'teams.restoreTeam': [id], 'teams.removeTeamGrouping': [id, 'fixture'],
    'tokens.createAccessToken': [{ name: 'fixture' }, id], 'tokens.revokeAccessToken': [{ id }, id],
    'user-secrets.createMySecret': [secret, id], 'user-secrets.replaceMySecret': [{ id, value: 'fixture' }, id],
    'user-secrets.deleteMySecret': [{ id }, id], 'user-secrets.importMySecrets': [batch, id],
    'workspace-secrets.createSecret': [secret, id], 'workspace-secrets.replaceSecret': [{ id, value: 'fixture' }, id],
    'workspace-secrets.deleteSecret': [{ id }, id], 'workspace-secrets.importSecrets': [{ ...batch, scope: { type: 'workspace' } }, id],
    'workspace-secrets.saveE2BKey': [{ apiKey }, id], 'workspace-secrets.deleteE2BKey': [id],
    'workspace-settings.updateWorkspace': [{ name: 'fixture' }, id], 'workspace-settings.transferWorkspace': [id, id],
    'workspace-settings.deleteWorkspace': [id, 'fixture'], 'workspace-settings.takeOverArchivedBot': [id, id],
    'workspace.switchWorkspace': [id], 'workspace.createWorkspaceInvitation': [{ workspaceId: id, emails: [email], role: 'member' }],
    'workspace.updateWorkspaceMember': [{ workspaceId: id, userId: id, role: 'member', status: 'active' }],
    'workspace.revokeWorkspaceInvitation': [id, id], 'workspace.acceptWorkspaceInvitation': ['0'.repeat(64)],
  } satisfies Partial<Record<import('../lib/desktop-rpc/schemas').DesktopActionName, unknown[]>>
  for (const [name, args] of Object.entries(writes)) {
    const action = desktopActions[name]
    const invoke = () => action.invoke(action.args.parse(args) as never[])
    for (const client of ['browser', 'desktop']) {
      const before = statements
      const options = { fresh: false, refresh: () => readSession({ headers, query: { disableCookieCache: true } }) }
      const result: unknown = await runRequestScope(createRequestScope(request), () => client === 'browser'
        ? withBrowserSession(headers.get('cookie')!, cachedIdentity, options, invoke)
        : withDesktopReadSession(cachedIdentity, options, invoke))
      assert.equal(statements - before, revoked.statements, client + ' ' + name)
      assert.ok(result && typeof result === 'object' && 'error' in result, name)
      if ('ok' in result) assert.equal(result.ok, false, name)
      else assert.equal(result.error, 'authRequired', name)
    }
  }

  // Once the cache is older than maxAge the read checks the database again (1 s here instead of 300 s).
  const { auth: short } = make(1)
  const shortHeaders = await signIn(short)
  assert.deepEqual(await read(short, shortHeaders), { userId: created.user.id, statements: 0 })
  await query('DELETE FROM session WHERE "userId"=$1', [created.user.id])
  await delay(1100)
  const expired = await read(short, shortHeaders)
  assert.equal(expired.userId, null)
  assert.ok(expired.statements > 0)
})

test('sensitive HTTP routes request a fresh session', async () => {
  const { readFile } = await import('node:fs/promises')
  const routes: Record<string, string[]> = {
    'app/api/account/deletion/route.ts': ['POST', 'DELETE'],
    'app/api/credentials/route.ts': ['DELETE'],
    'app/api/device-tokens/[tokenId]/revoke/route.ts': ['POST'],
    'app/api/devices/enrollment/route.ts': ['POST'],
    'app/api/integrations/composio/credentials/route.ts': ['POST'],
    'app/api/integrations/github/route.ts': ['DELETE'],
    'app/api/integrations/mcp/route.ts': ['POST', 'PATCH', 'DELETE'],
    'app/api/subscriptions/enrollments/bind/route.ts': ['POST'],
    'app/api/subscriptions/enrollments/handoff/route.ts': ['POST'],
    'app/api/subscriptions/enrollments/route.ts': ['POST'],
    'app/api/subscriptions/route.ts': ['POST'],
    'app/api/workspaces/[workspaceId]/audit-log/retention/route.ts': ['PUT'],
    'app/api/workspaces/[workspaceId]/computer-policy/route.ts': ['POST'],
    'app/api/workspaces/[workspaceId]/model-admission/route.ts': ['POST'],
  }
  const { inspectStripeApiRouteSource } = await import('../scripts/stripe-api-contract-policy.mjs')
  for (const [file, methods] of Object.entries(routes)) {
    const { methodContracts } = inspectStripeApiRouteSource(file, await readFile(file, 'utf8'))
    for (const method of methods) assert.equal(methodContracts.get(method)?.freshSession, true, `${file} ${method}`)
  }
})
