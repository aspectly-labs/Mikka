import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'

const target = process.env.E2E_DATABASE_URL
const allowed = !!target && disposableDatabase(process.env, target)
if (process.env.REQUIRE_DB === '1' && !allowed) throw new Error('Phone push Workspace tests need isolated loopback *_e2e databases')

test('existing phone installations stay bound to live native sessions', { skip: !allowed, timeout: 120_000 }, async t => {
  const app = new Pool({ connectionString: target, max: 1 })
  const workspace = new Pool({ connectionString: target, max: 1 })
  const admin = new Pool({ connectionString: target, max: 1 })
  const globals = globalThis as unknown as { mikkaPool?: Pool; workspacePool?: Pool }
  const previous = { app: globals.mikkaPool, workspace: globals.workspacePool }
  const oldEnvironment = { MIKKA_EDITION: process.env.MIKKA_EDITION, BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY }
  globals.mikkaPool = app; globals.workspacePool = workspace
  const origin = 'http://localhost:3100'
  process.env.MIKKA_EDITION = 'cloud'
  process.env.BETTER_AUTH_URL = origin
  process.env.BETTER_AUTH_SECRET ||= randomBytes(32).toString('hex')
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  const owner = 'phone-workspace-' + randomUUID(), peer = 'phone-peer-' + randomUUID()
  const workspaceId = randomUUID()
  const token = 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']'
  const peerToken = 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']'
  t.after(async () => {
    globals.mikkaPool = previous.app; globals.workspacePool = previous.workspace
    await admin.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, peer]])
    await admin.query('DELETE FROM mikka_workspaces WHERE id=$1', [workspaceId])
    await Promise.all([app.end(), workspace.end(), admin.end()])
    for (const [key, value] of Object.entries(oldEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  assert.equal((await admin.query('show server_version_num')).rows[0].server_version_num.slice(0, 2), '17')
  for (const id of [owner, peer]) await admin.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Phone fixture\',$2,true,now(),now())', [id, id + '@example.invalid'])
  await admin.query('INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1,$2,\'Phone fixture\',$3)', [workspaceId, owner, 'team'])
  await admin.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,\'Phone fixture\',$3,\'admin\',\'active\')', [workspaceId, owner, owner + '@example.invalid'])
  const { auth } = await import('../lib/auth')
  const context = await auth.$context
  const nativeSession = async (userId: string) => {
    const session = await context.internalAdapter.createSession(userId)
    assert.ok(session)
    return session
  }
  const ownerSession = await nativeSession(owner)
  const peerSession = await nativeSession(peer)
  const { GET, DELETE } = await import('../app/api/mobile/push-tokens/route')
  const request = (bearer: string, body?: unknown, cookie?: string) => new Request(origin + '/api/mobile/push-tokens', {
    method: 'DELETE', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  })
  const tokenRows = async () => (await admin.query('SELECT token,"userId","sessionId","deviceName" FROM mobile_push_tokens WHERE "userId"=ANY($1::text[]) ORDER BY token', [[owner, peer]])).rows
  // Seed the pre-archive installations. New devices can no longer register.
  const bind = async (session: typeof ownerSession, value: string, name?: string) => {
    const { rows } = await admin.query(`INSERT INTO mobile_push_tokens(id,"userId","sessionId",token,platform,"deviceName")
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(token) DO UPDATE SET "userId"=excluded."userId","sessionId"=excluded."sessionId"
      RETURNING id`, [randomUUID(), session.userId, session.id, value, name ? 'android' : 'ios', name ?? null])
    return rows[0].id as string
  }

  await bind(ownerSession, token)
  await bind(peerSession, peerToken)

  await t.test('the installation directory returns only the viewer’s active session bindings and safe display fields', async () => {
    const list = async (bearer: string) => {
      const response = await GET(new Request(origin + '/api/mobile/push-tokens', { headers: { authorization: 'Bearer ' + bearer } }))
      assert.equal(response.status, 200)
      assert.match(response.headers.get('cache-control') ?? '', /private, no-store/)
      const { installations } = await response.json() as {
        installations: { id: string; deviceName: string | null; platform: string; updatedAt: string; currentSession: boolean; label: string | null }[]
      }
      for (const item of installations) {
        assert.deepEqual(Object.keys(item).sort(), ['currentSession', 'deviceName', 'id', 'label', 'platform', 'updatedAt'])
        assert.ok(Number.isFinite(Date.parse(item.updatedAt)))
      }
      return installations
    }
    const otherSession = await nativeSession(owner)
    const otherToken = 'ExpoPushToken[' + randomUUID() + ']'
    try {
      const unauthenticated = await GET(new Request(origin + '/api/mobile/push-tokens'))
      assert.equal(unauthenticated.status, 401)
      await bind(otherSession, otherToken, 'Tablet')
      const owned = await list(ownerSession.token)
      assert.equal(owned.length, 2)
      assert.deepEqual(owned.map(item => [item.platform, item.deviceName, item.currentSession]), [
        ['android', 'Tablet', false], ['ios', null, true],
      ])
      const peerOnly = await list(peerSession.token)
      assert.equal(peerOnly.length, 1)
      assert.ok(!owned.some(item => item.id === peerOnly[0].id))
      assert.deepEqual((await list(otherSession.token)).map(item => item.currentSession), [true, false])
      assert.equal((await DELETE(request(ownerSession.token, { token: otherToken }))).status, 204)
      assert.equal((await list(ownerSession.token)).length, 2)
      await admin.query('UPDATE "session" SET "expiresAt"=now() WHERE id=$1', [otherSession.id])
      assert.deepEqual(await list(ownerSession.token), owned.filter(item => item.currentSession))
    } finally {
      await admin.query('DELETE FROM mobile_push_tokens WHERE token=$1', [otherToken])
      await admin.query('DELETE FROM "session" WHERE id=$1', [otherSession.id])
    }
  })

  await t.test('unsubscribe removes only the current native session binding by its confirmed installation ID', async () => {
    const { DELETE: unsubscribe } = await import('../app/api/mobile/push-tokens/[id]/route')
    const otherSession = await nativeSession(owner)
    const value = 'ExpoPushToken[' + randomUUID() + ']'
    const remove = (bearer: string, id: string) =>
      unsubscribe(request(bearer), { params: Promise.resolve({ id }) })
    try {
      const id = await bind(ownerSession, value)
      assert.ok(id)
      assert.equal((await remove(otherSession.token, id)).status, 404)
      assert.equal((await remove(peerSession.token, id)).status, 404)
      assert.equal(await bind(otherSession, value), id)
      assert.equal((await remove(ownerSession.token, id)).status, 404)
      assert.equal(await bind(peerSession, value), id)
      assert.equal((await remove(otherSession.token, id)).status, 404)
      const response = await remove(peerSession.token, id)
      assert.equal(response.status, 204)
      assert.equal(await response.text(), '')
      assert.equal((await remove(peerSession.token, id)).status, 404)
      assert.equal((await admin.query('SELECT id FROM mobile_push_tokens WHERE token=$1', [value])).rowCount, 0)
    } finally {
      await admin.query('DELETE FROM mobile_push_tokens WHERE token=$1', [value])
      await admin.query('DELETE FROM "session" WHERE id=$1', [otherSession.id])
    }
  })

  await t.test('unsubscription requires the real active native session and a bounded token', async () => {
    const { createLegacyPersonalAccessToken } = await import('../lib/tokens/store')
    const pat = await createLegacyPersonalAccessToken(owner, workspaceId, { name: 'Phone negative fixture', expiresAt: null })
    const signature = createHmac('sha256', context.secret).update(ownerSession.token).digest('base64')
    const cookie = context.authCookies.sessionToken.name + '=' + encodeURIComponent(ownerSession.token + '.' + signature)
    const snapshot = await tokenRows()
    assert.equal((await DELETE(request(pat.token, { token }, cookie))).status, 401)
    assert.equal((await DELETE(request(ownerSession.token, { token: 'x'.repeat(1024) }))).status, 413)
    for (const extra of [{ sessionId: peerSession.id }, { userId: peer }, { principal: { kind: 'session', sessionId: peerSession.id } }]) {
      assert.equal((await DELETE(request(ownerSession.token, { token, ...extra }))).status, 400)
    }
    assert.deepEqual(await tokenRows(), snapshot)
    const expired = await nativeSession(owner)
    await admin.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [expired.id])
    assert.equal((await DELETE(request(expired.token, { token }))).status, 401)
    const revoked = await nativeSession(owner)
    await admin.query('DELETE FROM "session" WHERE id=$1', [revoked.id])
    assert.equal((await DELETE(request(revoked.token, { token }))).status, 401)
    assert.deepEqual(await tokenRows(), snapshot)
  })

  await t.test('late sign-out cannot delete a newer binding', async () => {
    const replacement = await nativeSession(owner)
    await bind(replacement, token)
    assert.equal((await DELETE(request(ownerSession.token, { token }))).status, 204)
    assert.equal((await admin.query('SELECT "sessionId" FROM mobile_push_tokens WHERE token=$1', [token])).rows[0].sessionId, replacement.id)
    assert.equal((await DELETE(request(replacement.token, { token }))).status, 204)
    assert.equal((await admin.query('SELECT id FROM mobile_push_tokens WHERE token=$1', [token])).rowCount, 0)
  })
})
