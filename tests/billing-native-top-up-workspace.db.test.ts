import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { basePath } from '@mikka/protocol/app-paths'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { dbUrl, seedPersonalWorkspace, seedUser, seedWorkspace } from './support/workspace-admin-db'

if (dbUrl && !disposableDatabase()) throw new Error('Native top-up Workspace tests require an isolated fixture database')

test('native top-up reads and refused writes preserve Workspace and session contracts', {
  skip: !dbUrl, timeout: 60_000,
}, async t => {
  const origin = 'https://native-topup-workspace.example.invalid'
  const env = {
    MIKKA_EDITION: 'cloud', MIKKA_BASE_PATH: basePath, BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  }
  const previous = Object.entries(env).map(([key, value]) => {
    const original = process.env[key]
    process.env[key] = value
    return [key, original] as const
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
    throw new Error('This fixture has no provider/network fallback')
  }) satisfies typeof fetch)
  t.after(() => assert.equal(externalRequests, 0, 'reads and denied writes must not contact the payment provider'))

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
  const { defaultWorkspaceName } = await import('../lib/workspace-name')
  const templates = new Set(['/api/auth/[...all]', '/api/workspaces/[workspaceId]/billing/top-up'])
  const mounted = routes.filter(route => templates.has(route.template))
  assert.equal(mounted.length, templates.size)
  const app = createApiHandler(mounted)
  const dispatch = (path: string, init?: RequestInit) => app.fetch(new Request(new URL(withBasePath(path), origin), init))

  const authContext = await auth.$context
  async function signIn(userId: string, fixtureIp: string) {
    const password = randomBytes(24).toString('base64url')
    await authContext.internalAdapter.createAccount({ accountId: userId, providerId: 'credential', userId,
      password: await authContext.password.hash(password) })
    const signed = await dispatch('/api/auth/sign-in/email', {
      // In-process fixture requests model two different browser clients; keep
      // the genuine DB-backed sign-in limiter active alongside other DB suites.
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': fixtureIp },
      body: JSON.stringify({ email: `${userId}@example.invalid`, password }),
    })
    assert.equal(signed.status, 200, 'the test must use a real signed-in browser')
    const cookie = signed.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie, 'the browser must send the signed-in session')
    return (path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set('cookie', cookie)
      if (init?.method === 'POST') headers.set('origin', origin)
      return dispatch(path, { ...init, headers })
    }
  }

  async function workspaceSnapshot(userId: string, workspaceId: string) {
    const workspaces = await observer.query<{ id: string; kind: string; name: string }>(`select id, kind, name
      from mikka_workspaces where id=$1 or "userId"=$2 order by id`, [workspaceId, userId])
    const members = await observer.query(`select "workspaceId",name,email,role,status from mikka_workspace_members
      where "userId"=$1 order by "workspaceId"`, [userId])
    return { workspaces: workspaces.rows, members: members.rows }
  }

  const route = (workspaceId: string) => `/api/workspaces/${workspaceId}/billing/top-up`
  const statusPath = (workspaceId: string) => `${route(workspaceId)}?requestId=${randomUUID()}`
  async function readMissing(response: Response) {
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { state: 'not_found' })
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
  }

  async function signInToTeam(name: string, fixtureIp: string) {
    const actorId = await seedUser(observer, name)
    const { id: workspaceId } = await seedWorkspace(observer, actorId, [{ userId: actorId, role: 'admin' }])
    const browser = await signIn(actorId, fixtureIp)
    const before = await workspaceSnapshot(actorId, workspaceId)
    assert.deepEqual(before.workspaces.map(({ id, kind }) => [id, kind]), [[workspaceId, 'team']],
      'the existing actor starts with one team Workspace and no personal Workspace')
    assert.equal(before.members.length, 1)
    return { actorId, workspaceId, browser, before }
  }

  const statusBrowser = await signInToTeam('native-status-team-only', '198.51.100.72')
  const deniedBrowser = await signInToTeam('native-stale-buyer-team-only', '198.51.100.73')
  await t.test('ordinary status read does not provision a personal Workspace or membership for a team admin', async () => {
    const { actorId, workspaceId, browser, before } = statusBrowser
    await readMissing(await browser(statusPath(workspaceId)))
    assert.deepEqual(await workspaceSnapshot(actorId, workspaceId), before, 'status does not write Workspace or membership')
  })
  await t.test('refusing a stale checkout buyer does not change Workspace or membership', async () => {
    const { actorId, workspaceId, browser, before } = deniedBrowser
    const response = await browser(route(workspaceId), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        requestId: randomUUID(), priceId: 'price_workspace_fixture', expectedActorId: statusBrowser.actorId,
      }),
    })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'workspaceAccessDenied' })
    assert.deepEqual(await workspaceSnapshot(actorId, workspaceId), before, 'refused Checkout writes no Workspace or membership')
  })
  await t.test('a status read in a different browser locale does not rename the selected Workspace', async () => {
    const { actorId, browser } = statusBrowser
    const name = 'native-status-team-only'
    const workspaceId = await seedPersonalWorkspace(observer, actorId)
    const storedName = defaultWorkspaceName('zh-CN', name)
    assert.notEqual(storedName, defaultWorkspaceName('en', name))
    await observer.query('update mikka_workspaces set name=$2 where id=$1', [workspaceId, storedName])
    const before = await workspaceSnapshot(actorId, workspaceId)
    assert.equal(before.workspaces.find(row => row.id === workspaceId)?.name, storedName)
    await readMissing(await browser(statusPath(workspaceId), { headers: { 'accept-language': 'en' } }))
    assert.deepEqual(await workspaceSnapshot(actorId, workspaceId), before, 'status is not Workspace name maintenance')
  })
  await t.test('the status route retains explicit Workspace admin and selected Workspace checks', async () => {
    const { actorId, workspaceId, browser } = statusBrowser
    const before = await workspaceSnapshot(actorId, workspaceId)
    const personal = before.workspaces.find(row => row.kind === 'personal')
    assert.ok(personal)
    await readMissing(await browser(statusPath(workspaceId), { headers: { 'x-mikka-workspace-id': personal.id } }))
    assert.equal((await browser(statusPath(workspaceId), {
      headers: { 'x-mikka-workspace-id': deniedBrowser.workspaceId },
    })).status, 403, 'an inaccessible selection must not be silently ignored')
    const setRole = (role: 'admin' | 'member') => observer.query(`update mikka_workspace_members
      set role=$3 where "workspaceId"=$1 and "userId"=$2`, [workspaceId, actorId, role])
    assert.equal((await setRole('member')).rowCount, 1)
    const member = await workspaceSnapshot(actorId, workspaceId)
    try {
      assert.equal((await browser(statusPath(workspaceId))).status, 403)
      assert.deepEqual(await workspaceSnapshot(actorId, workspaceId), member)
    } finally {
      await setRole('admin')
    }
  })
  async function readAgingSession({ actorId, browser, workspaceId }: Awaited<ReturnType<typeof signInToTeam>>) {
    const sessionTimes = async () => (await observer.query('select "expiresAt","updatedAt" from "session" where "userId"=$1', [actorId])).rows
    const nearRenewal = await observer.query(`update "session" set "expiresAt"=now()+interval '1 day',
      "updatedAt"=now()-interval '6 days' where "userId"=$1`, [actorId])
    assert.equal(nearRenewal.rowCount, 1)
    const before = await sessionTimes()
    const response = await browser(statusPath(workspaceId))
    await readMissing(response)
    return { before, after: await sessionTimes(), cookies: response.headers.getSetCookie() }
  }
  function assertNoRenewal(observation: Awaited<ReturnType<typeof readAgingSession>>) {
    assert.deepEqual(observation.after, observation.before, 'a valid status read does not roll session expiry or age forward')
    assert.deepEqual(observation.cookies, [], 'a valid status response has no renewal cookie')
  }
  async function expireSession(actorId: string) {
    const expired = await observer.query(`update "session" set "expiresAt"=now()-interval '1 second'
      where "userId"=$1`, [actorId])
    assert.equal(expired.rowCount, 1)
  }
  await t.test('Workspace second-factor checks keep the same session without renewing or waiving assurance', async () => {
    const { actorId, workspaceId, browser } = statusBrowser
    // The real signed-in session predates this policy, so its documented
    // existing-session allowance still qualifies. A newer unenrolled session would not.
    assert.equal((await observer.query('update mikka_workspaces set "twoFactorRequiredAt"=now() where id=$1', [workspaceId])).rowCount, 1)
    try {
      const observation = await readAgingSession(statusBrowser)
      assert.equal((await observer.query(`update mikka_workspaces set "twoFactorRequiredAt"=
        (select "createdAt" from session where "userId"=$2) where id=$1`, [workspaceId, actorId])).rowCount, 1)
      const denied = await browser(statusPath(workspaceId))
      assert.equal(denied.status, 403, 'an unverified session no longer entitled to the existing-session allowance is denied')
      assert.deepEqual(await denied.json(), { error: 'workspaceAccessDenied' })
      assertNoRenewal(observation)
    } finally {
      await observer.query('update mikka_workspaces set "twoFactorRequiredAt"=null where id=$1', [workspaceId])
    }
  })
  await t.test('Organization SSO checks honor only the current owner’s live assurance and do not renew it', async () => {
    const { actorId, workspaceId, browser } = deniedBrowser
    const organizationId = randomUUID(), providerId = randomUUID(), identityId = randomUUID()
    const issuer = 'https://checkout-sso-fixture.example.invalid'
    await observer.query(`insert into mikka_organizations (id,name,"createdBy") values ($1,'Checkout SSO Fixture',$2)`, [organizationId, actorId])
    await observer.query('insert into mikka_organization_workspaces ("workspaceId","organizationId") values ($1,$2)', [workspaceId, organizationId])
    await observer.query('insert into enterprise_org_policy ("organizationId","enforceSso") values ($1,true)', [organizationId])
    await observer.query(`insert into enterprise_sso_provider (id,"providerId","organizationScopeId","userId",issuer,domain,"domainVerified","oidcConfig","domainTokenHash")
      values ($1,$2,$3,$4,$5,$6,true,'{}',$7)`, [randomUUID(), providerId, organizationId, actorId, issuer, `${organizationId}.example.invalid`, randomUUID()])
    await observer.query('insert into enterprise_identity (id,"providerId",issuer,subject,"userId") values ($1,$2,$3,$4,$4)',
      [identityId, providerId, issuer, actorId])
    // Seed only the durable SSO receipt for this real local session; no identity provider is contacted.
    async function setAssurance(granted: boolean) {
      const changed = await observer.query(`update session set "enterpriseOrganizationId"=$2,"enterpriseProviderId"=$3,"enterpriseIdentityId"=$4
        where "userId"=$1`, [actorId, granted ? organizationId : null, granted ? providerId : null, granted ? identityId : null])
      assert.equal(changed.rowCount, 1)
    }
    assert.equal((await browser(statusPath(workspaceId))).status, 403, 'a password-only session is not SSO-assured')
    await setAssurance(true)
    const observation = await readAgingSession(deniedBrowser)
    await setAssurance(false)
    const unassured = await browser(statusPath(workspaceId))
    assert.equal(unassured.status, 403, 'the same live cookie no longer qualifies after assurance is removed')
    assert.deepEqual(await unassured.json(), { error: 'workspaceAccessDenied' })
    await setAssurance(true)
    await expireSession(actorId)
    assert.equal((await browser(statusPath(workspaceId))).status, 401, 'expired SSO session still requires fresh authentication')
    assertNoRenewal(observation)
  })
  await t.test('status checks the current stored session without renewing a valid one', async () => {
    const observation = await readAgingSession(statusBrowser)
    await expireSession(statusBrowser.actorId)
    assert.equal((await statusBrowser.browser(statusPath(statusBrowser.workspaceId))).status, 401, 'status must not accept a cached expired session')
    assertNoRenewal(observation)
  })
})
