import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { seedBot, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

const base = process.env.E2E_DATABASE_URL
const valid = disposableDatabase() && base === process.env.MIKKA_DATABASE_URL && base === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Host Eve scope tests require matching isolated loopback PostgreSQL URLs')

test('host Eve authentication denies stale or foreign scope without hiding PostgreSQL failures', { skip: !valid }, async t => {
  const admin = new Pool({ connectionString: base, max: 2 })
  const [{ authenticateEveRequest, internalEveAuthorization }, { scopeAuth }, { createRequestDatabaseScope, pool }, { workspacePool }] = await Promise.all([
    import('./auth'), import('./scope'), import('../db'), import('../workspace-db'),
  ])
  const routed = createRequestDatabaseScope(base!)
  const owner = await seedUser(admin, 'host-auth-owner'), peer = await seedUser(admin, 'host-auth-peer')
  const a = await seedWorkspace(admin, owner, [{ userId: owner, role: 'admin' }])
  const b = await seedWorkspace(admin, peer, [{ userId: peer, role: 'admin' }])
  const bot = await seedBot(admin, a.id, owner), foreignBot = await seedBot(admin, b.id, peer)
  const scope = { ownerId: owner, botId: bot, workspaceId: a.id, surface: 'web' as const }
  const request = (value = scope) => new Request('http://127.0.0.1/eve/v1/session', {
    method: 'POST', headers: { authorization: internalEveAuthorization(value) },
  })
  const issuedWhileActive = request()
  const counts = async () => (await admin.query(`SELECT
    (SELECT count(*) FROM eve_sessions WHERE owner_id=$1) AS sessions,
    (SELECT count(*) FROM coordinator_events WHERE "userId"=$1) AS events,
    (SELECT count(*) FROM user_fact_uses WHERE "userId"=$1) AS uses`, [owner])).rows[0]
  const before = await counts()
  try {
    await routed.run(async () => {
      await t.test('an active exact owner, Bot and workspace retains its native principal', async () => {
        assert.deepEqual(await authenticateEveRequest(issuedWhileActive), { ...scopeAuth(scope), allowAgentInfo: true })
        assert.equal(await authenticateEveRequest(request(), async () => ({ expectedOwnerId: peer })), null)
        assert.equal(await authenticateEveRequest(request(), async () => ({ expectedWorkspaceId: b.id })), null)
      })
      await t.test('revoking current membership invalidates an already issued host credential', async () => {
        await admin.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [a.id, owner])
        try { assert.equal(await authenticateEveRequest(issuedWhileActive), null) }
        finally { await admin.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [a.id, owner]) }
      })
      await t.test('a foreign Bot cannot be authenticated by a valid signature for another owner', async () => {
        assert.equal(await authenticateEveRequest(request({ ...scope, botId: foreignBot, workspaceId: b.id })), null)
      })
      await t.test('a missing Bot is a credential refusal', async () => {
        assert.equal(await authenticateEveRequest(request({ ...scope, botId: randomUUID() })), null)
      })
      await t.test('an unexpected real PostgreSQL schema error still reaches the caller', async () => {
        const emptyName = `host_auth_empty_${randomUUID().replaceAll('-', '')}_e2e`
        const emptyUrl = new URL(base!)
        emptyUrl.pathname = `/${emptyName}`
        await createTestDatabase(admin, emptyName, 'template0')
        const broken = createRequestDatabaseScope(emptyUrl.href)
        try {
          await assert.rejects(broken.run(() => authenticateEveRequest(request())), error => {
            assert.ok(error instanceof Error)
            assert.equal((error as Error & { code?: string }).code, '42P01')
            assert.match(error.message, /bots/)
            return true
          })
        } finally {
          await broken.close()
          await dropTestDatabase(admin, emptyName)
        }
      })
      await t.test('admission and refusals leave native and memory records unchanged', async () => {
        assert.deepEqual(await counts(), before)
        assert.deepEqual(await authenticateEveRequest(request()), { ...scopeAuth(scope), allowAgentInfo: true })
      })
    })
  } finally {
    try {
      await admin.query('DELETE FROM bots WHERE "ownerId"=ANY($1::text[])', [[owner, peer]])
      await admin.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [[a.id, b.id]])
      await admin.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, peer]])
    } finally {
      await routed.close()
      await Promise.all([pool.end(), workspacePool.end(), admin.end()])
    }
  }
})
