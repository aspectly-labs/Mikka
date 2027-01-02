import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { basePath } from '@mikka/protocol/app-paths'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'

if (dbUrl && !disposableDatabase()) throw new Error('Bot Environment API tests require an isolated fixture database')

test('the actually seeded and later Bot have the same Environment authority before and after exchanging display names', {
  skip: !dbUrl, timeout: 60_000,
}, async t => {
  const origin = 'https://bot-environment-fixture.example.invalid'
  const env = {
    MIKKA_EDITION: 'cloud', MIKKA_BASE_PATH: basePath, BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  }
  const previous = Object.entries(env).map(([key, value]) => {
    const old = process.env[key]
    process.env[key] = value
    return [key, old] as const
  })
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let externalRequests = 0
  t.mock.method(globalThis, 'fetch', (async () => {
    externalRequests++
    throw new Error('The Bot Environment fixture has no external provider fallback')
  }) satisfies typeof fetch)
  t.after(() => assert.equal(externalRequests, 0))
  const observer = new Pool({ connectionString: dbUrl, max: 1 })
  t.after(() => observer.end())
  const { pool } = await import('../lib/db')
  t.after(() => pool.end())
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(() => workspacePool.end())
  const { auth } = await import('../lib/auth')
  const { routes } = await import('../apps/api/generated/routes')
  const { createApiHandler } = await import('../apps/api/src/application')
  const { withBasePath } = await import('../lib/base-path')
  const { DESKTOP_RPC_VERSION, decode, encode } = await import('../lib/desktop-rpc/wire')
  const { WORKSPACE_SELECTION_HEADER } = await import('../lib/workspace-selection')
  const { ensureCoordinatorBot } = await import('../lib/computer/auto-runtime')
  const templates = new Set(['/api/auth/[...all]', '/api/rpc'])
  const mounted = routes.filter(route => templates.has(route.template))
  assert.equal(mounted.length, templates.size)
  const app = createApiHandler(mounted)
  const dispatch = (path: string, init: RequestInit) => app.fetch(new Request(new URL(withBasePath(path), origin), init))

  const authContext = await auth.$context
  async function signIn(userId: string, fixtureIp: string) {
    const password = randomBytes(24).toString('base64url')
    await authContext.internalAdapter.createAccount({ accountId: userId, providerId: 'credential', userId,
      password: await authContext.password.hash(password) })
    const response = await dispatch('/api/auth/sign-in/email', {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': fixtureIp },
      body: JSON.stringify({ email: `${userId}@example.invalid`, password }),
    })
    assert.equal(response.status, 200, 'exercise the API with a real signed-in browser')
    const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie)
    return async <T>(action: string, args: unknown[], workspaceId: string) => {
      const result = await dispatch('/api/rpc', {
        method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', 'x-mikka-rpc': '1',
          [WORKSPACE_SELECTION_HEADER]: workspaceId, 'x-forwarded-for': fixtureIp },
        body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action, args: encode(args) }),
      })
      const envelope = await result.json() as { ok: boolean; result?: unknown; error?: { code: string } }
      return { status: result.status, ok: envelope.ok, error: envelope.error?.code,
        result: envelope.ok ? decode(envelope.result) as T : undefined }
    }
  }
  function actionResult<T>(reply: { status: number; ok: boolean; error?: string; result?: T }) {
    assert.equal(reply.status, 200, reply.error)
    assert.equal(reply.ok, true)
    assert.ok(reply.result !== undefined)
    return reply.result
  }

  const actor = await seedUser(observer, 'bot-environment-owner')
  const peerActor = await seedUser(observer, 'bot-environment-peer')
  const { id: workspaceId } = await seedWorkspace(observer, actor, [
    { userId: actor, role: 'admin' }, { userId: peerActor, role: 'member' },
  ])
  const { id: otherWorkspace } = await seedWorkspace(observer, actor, [{ userId: actor, role: 'admin' }])
  const owner = await signIn(actor, '192.0.2.146'), peer = await signIn(peerActor, '192.0.2.147')
  async function environment(tenant: string, name: string, offset: number, scope: 'workspace' | 'personal' = 'workspace') {
    const id = randomUUID()
    await observer.query(`insert into workspace_environments (id,"workspaceId",name,configuration,scope,"ownerId","createdBy","updatedBy","createdAt")
      values ($1,$2,$3,'{}',$4,$5,$6,$6,$7)`, [id, tenant, name, scope, scope === 'personal' ? actor : null, actor, new Date(Date.now() + offset)])
    return id
  }
  const existing = await environment(workspaceId, 'Shared fixture', -60_000)
  const alternate = await environment(workspaceId, 'Other shared fixture', -30_000)
  const personal = await environment(workspaceId, 'Owner-only fixture', 0, 'personal')
  const foreign = await environment(otherWorkspace, 'Separate Workspace fixture', 0)
  const scope = { userId: actor, workspaceId }
  const persisted = async () => (await observer.query<{
    id: string; name: string; environmentId: string; color: string; shape: string; model: string | null;
  }>('select id,name,"environmentId",color,shape,model from bots where "workspaceId"=$1 and "ownerId"=$2 order by id', [workspaceId, actor])).rows

  assert.deepEqual(await persisted(), [], 'the fixture must start with no Bot to fall back to')
  const seededId = await ensureCoordinatorBot(pool, scope)
  const [seeded] = await persisted()
  assert.equal(seeded.id, seededId)
  assert.equal(seeded.name, 'Coordinator')
  const shared = seeded.environmentId
  assert.ok(shared && !new Set<string>([existing, alternate, personal, foreign]).has(shared))
  const ordinaryName = 'Research fixture'
  type BotReply = { id?: string; name?: string; error?: string }
  const ordinary = actionResult(await owner<BotReply>('bots.createBot', [
    { name: ordinaryName, color: seeded.color, shape: seeded.shape, environmentId: shared }, workspaceId,
  ], workspaceId))
  assert.ok(ordinary.id)
  assert.notEqual(ordinary.id, seededId)
  const pair = [seededId, ordinary.id]
  assert.deepEqual((await observer.query('select "botId" from coordinator_bots where "ownerId"=$1 and "workspaceId"=$2',
    [actor, workspaceId])).rows, [{ botId: seededId }], 'prove a real seed, not the earliest ordinary Bot alias')

  type Settings = { environmentId?: string; error?: string }
  type Choices = { environments?: { id: string }[]; error?: string }
  const profile = (client: typeof owner, botId: string, tenant = workspaceId) =>
    client<Settings>('bots.getBotSettings', [botId, tenant], tenant)
  const update = (client: typeof owner, botId: string, fields: { name?: string; environmentId?: string }, tenant = workspaceId) =>
    client<BotReply>('bots.updateBot', [{ botId, ...fields }, tenant], tenant)
  const list = (client: typeof owner, tenant: string) => client<Choices>('bots.listBotEnvironments', [tenant], tenant)

  await t.test('the API offers shared live Environments only and rejects unavailable links at creation', async () => {
    const app = 'v2/github.com/example/app', docs = 'v2/github.com/example/docs'
    await observer.query('UPDATE workspace_environments SET configuration=$2,repositories=$3 WHERE id=$1',
      [alternate, { repositoryKeys: [app] }, JSON.stringify([{ key: docs, clone: 'demand' }])])
    const offered = actionResult(await list(owner, workspaceId)).environments
    assert.deepEqual(offered?.map(row => row.id), [existing, alternate, shared])
    assert.partialDeepStrictEqual(offered?.[1], { repositoryKeys: [app], configuredRepositoryKeys: [app, docs] })
    assert.deepEqual(actionResult(await list(owner, otherWorkspace)).environments?.map(row => row.id), [foreign])
    assert.equal(actionResult(await list(peer, otherWorkspace)).error, 'workspaceAccessDenied')
    const missing = await owner<BotReply>('bots.createBot', [{ name: 'No Environment', shape: seeded.shape }, workspaceId], workspaceId)
    assert.deepEqual([missing.status, missing.ok, missing.error], [400, false, 'botEnvironmentUnavailable'])
    for (const [index, environmentId] of [personal, foreign].entries()) {
      // Test creation as well as immutable updates so the existing binding
      // constraint cannot mask an incorrectly accepted Environment.
      const reply = await owner<BotReply>('bots.createBot', [
        { name: `Rejected fixture ${index}`, shape: seeded.shape, environmentId }, workspaceId,
      ], workspaceId)
      assert.deepEqual([reply.status, reply.ok, reply.error], [400, false, 'botEnvironmentUnavailable'])
    }
    assert.equal((await persisted()).length, 2)
  })
  async function checkParity(names: string[]) {
    const views = []
    for (const botId of pair) {
      const allowed = actionResult(await profile(owner, botId))
      assert.equal(allowed.error, undefined)
      assert.equal(allowed.environmentId, shared)
      views.push(allowed)
      assert.equal(actionResult(await update(owner, botId, { environmentId: shared })).id, botId)
      assert.equal(actionResult(await update(owner, botId, { environmentId: alternate })).error, 'botEnvironmentUnavailable')
      assert.equal(actionResult(await profile(peer, botId)).error, 'botNotFound')
      assert.equal(actionResult(await update(peer, botId, { environmentId: shared })).error, 'botNotFound')
      // This same owner can operate in the other Workspace. A valid rename
      // has no Environment check that could mask a missing Bot scope check.
      assert.equal(actionResult(await profile(owner, botId, otherWorkspace)).error, 'botNotFound')
      assert.equal(actionResult(await update(owner, botId, { name: 'Not applied fixture' }, otherWorkspace)).error, 'botNotFound')
    }
    assert.deepEqual(views[0], views[1], 'equal configuration yields equal profile authority')
    const rows = await persisted()
    assert.deepEqual(pair.map(id => rows.find(row => row.id === id)?.name), names)
    assert.deepEqual(rows.map(({ environmentId, model, shape, color }) => [environmentId, model, shape, color]),
      pair.map(() => [shared, seeded.model, seeded.shape, seeded.color]))
  }
  await t.test('equal settings and permissions before either name changes', () => checkParity(['Coordinator', ordinaryName]))
  await t.test('the same real RPC permits swapping names without transferring permissions', async () => {
    assert.equal(actionResult(await update(owner, seededId, { name: 'Seeded fixture' })).name, 'Seeded fixture')
    assert.equal(actionResult(await update(owner, pair[1], { name: 'Coordinator' })).name, 'Coordinator')
    assert.equal(actionResult(await update(owner, seededId, { name: ordinaryName })).name, ordinaryName)
    await checkParity([ordinaryName, 'Coordinator'])
  })
  await t.test('an owner can explicitly create and keep a binding to another shared Environment', async () => {
    const name = 'Explicit environment fixture'
    const created = actionResult(await owner<BotReply>('bots.createBot', [
      { name, color: seeded.color, shape: seeded.shape, environmentId: alternate }, workspaceId,
    ], workspaceId))
    assert.ok(created.id)
    assert.ok(!pair.includes(created.id))
    assert.equal(actionResult(await profile(owner, created.id)).environmentId, alternate)
    assert.equal(actionResult(await update(owner, created.id, { environmentId: alternate })).id, created.id)
    const rows = await persisted()
    assert.equal(rows.length, 3)
    assert.deepEqual(rows.filter(row => row.id === created.id).map(row => [row.name, row.environmentId]), [[name, alternate]])
  })
})
