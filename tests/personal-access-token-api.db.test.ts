import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedUser, seedWorkspace, seedBot, seedTeam } from './support/workspace-admin-db'

/** Real HTTP, token storage, membership and route logic. Only Next's request
 * context and the existing cookie-session boundary are supplied by the fixture. */
test('PAT bearer authenticates existing GET/POST routes with owner/workspace checks', { skip: !dbUrl }, async t => {
  const pool = new Pool({ connectionString: dbUrl })
  const previousAgentKit = process.env.MIKKA_AGENT_KIT
  process.env.MIKKA_AGENT_KIT = '1'
  const previousFlag = process.env.MIKKA_CLOUD_COMPUTER_TASKS
  process.env.MIKKA_CLOUD_COMPUTER_TASKS = '1'
  const previousByos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  const owner = await seedUser(pool, 'pat-owner'), member = await seedUser(pool, 'pat-member')
  const ws = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const ownBot = await seedBot(pool, ws.id, owner), otherBot = await seedBot(pool, other.id, owner)
  const ownTeam = await seedTeam(pool, ws.id, owner), otherTeam = await seedTeam(pool, other.id, owner)
  const groups = [randomUUID(), randomUUID()]
  for (const [index, workspaceId] of [ws.id, other.id].entries()) {
    await pool.query(`INSERT INTO conversations (id,"workspaceId",kind,title,"createdBy") VALUES ($1,$2,'group','PAT fixture group',$3)`, [groups[index], workspaceId, owner])
    await pool.query(`INSERT INTO conversation_members ("conversationId","memberType","memberId",role) VALUES ($1,'user',$2,'owner')`, [groups[index], owner])
  }
  let currentHeaders = new Headers()
  let cookieReads = 0
  mock.module('@/lib/server-runtime/headers', { namedExports: {
    headers: async () => currentHeaders,
    cookies: async () => ({ get: (name: string) => name === 'mikka-workspace' ? { value: other.id } : undefined }),
  } })
  mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en', getTranslations: async () => Object.assign((code: string) => code, { has: () => true }) } })
  mock.module('@/lib/auth', { namedExports: { MOBILE_APP_ORIGIN: 'mikka://', auth: { api: { getSession: async () => {
    cookieReads++
    return currentHeaders.has('cookie') ? { user: { id: owner }, session: { id: 'browser-session' } } : null
  } } } } })
  const next = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after: () => {} } })
  mock.module('@/app/actions/coordinator', { namedExports: Object.fromEntries(['getCoordinatorChat', 'pollCoordinatorChat', 'coordinatorHistory', 'sendCoordinatorMessage'].map(name => [name, async () => { throw new Error('PAT must not use cookie action') }])) })
  const store = await import('../lib/tokens/store')
  const { getApiSession } = await import('../lib/api-auth')
  const workspaceRoute = await import('../app/api/workspace/route')
  const policyRoute = await import('../app/api/workspaces/[workspaceId]/computer-policy/route')
  const switcherRoute = await import('../app/api/workspace/switcher/route')
  const botRoute = await import('../app/api/bots/[botId]/definition/route')
  const groupRoute = await import('../app/api/conversations/route')
  const teamRoute = await import('../app/api/teams/[teamId]/members/route')
  const searchRoute = await import('../app/api/search/route')
  const mobileTasks = await import('../app/api/mobile/tasks/route')
  const mobileChat = await import('../app/api/mobile/chat/route')
  const mobileImage = await import('../app/api/mobile/chat/image/route')
  const pullRequestStatusRoute = await import('../app/api/github/pull-request-status/route')
  const computerRunsRoute = await import('../app/api/bots/[botId]/computer/runs/route')
  const token = await store.createLegacyPersonalAccessToken(owner, ws.id, { name: 'API test' })
  const memberToken = await store.createLegacyPersonalAccessToken(member, ws.id, { name: 'Member API test' })
  const server = createServer(async (req, res) => {
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url}`
      currentHeaders = new Headers(Object.entries(req.headers).flatMap<[string, string]>(([key, value]) => typeof value === 'string' ? [[key, value]] : []))
      const body = req.method === 'POST' ? await new Promise<string>((resolve, reject) => { let value = ''; req.on('data', chunk => { value += chunk }); req.on('end', () => resolve(value)); req.on('error', reject) }) : undefined
      const request = new Request(url, { method: req.method, headers: currentHeaders, body })
      const pathname = new URL(url).pathname
      const response = pathname === '/api/workspace/switcher' ? await switcherRoute.GET(request)
        : pathname === '/api/workspace' ? await workspaceRoute.GET(request)
        : pathname.startsWith('/api/bots/') ? await botRoute.GET(request, { params: Promise.resolve({ botId: pathname.split('/')[3] }) })
        : pathname === '/api/conversations' ? await (req.method === 'POST' ? groupRoute.POST : groupRoute.GET)(request)
        : pathname.startsWith('/api/teams/') ? await teamRoute.GET(request, { params: Promise.resolve({ teamId: pathname.split('/')[3] }) })
        : pathname === '/api/mobile/tasks' ? await mobileTasks.GET(request)
        : pathname === '/api/mobile/chat' ? await (req.method === 'POST' ? mobileChat.POST : mobileChat.GET)(request)
        : pathname === '/api/mobile/chat/image' ? await mobileImage.GET(request)
        : pathname === '/api/search' ? await searchRoute.GET(request)
        : pathname === '/api/github/pull-request-status' ? await pullRequestStatusRoute.POST(request)
        : pathname.startsWith('/api/computer-runs/') ? await computerRunsRoute.POST(request, { params: Promise.resolve({ botId: pathname.split('/')[3] }) })
        : await (req.method === 'POST' ? policyRoute.POST : policyRoute.GET)(request, { params: Promise.resolve({ workspaceId: pathname.split('/')[3] }) })
      res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer()))
    } catch { res.writeHead(500); res.end('fixture handler failed') }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const call = (bearer: string, workspaceId = ws.id, method = 'GET') => fetch(`${origin}/api/workspaces/${workspaceId}/computer-policy`, {
    method, headers: { authorization: `Bearer ${bearer}`, origin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ permission: 'deny' }) } : {}),
  })
  t.after(async () => {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    if (previousAgentKit === undefined) delete process.env.MIKKA_AGENT_KIT; else process.env.MIKKA_AGENT_KIT = previousAgentKit
    if (previousFlag === undefined) delete process.env.MIKKA_CLOUD_COMPUTER_TASKS; else process.env.MIKKA_CLOUD_COMPUTER_TASKS = previousFlag
    if (previousByos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = previousByos
    mock.restoreAll()
    const [{ pool: appPool }, { workspacePool }] = await Promise.all([import('../lib/db'), import('../lib/workspace-db')])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  await t.test('GET and POST accept the token owner and record usage', async () => {
    assert.equal((await call(token.token)).status, 200)
    assert.equal((await call(token.token, ws.id, 'POST')).status, 200)
    assert.equal((await (await call(token.token)).json()).permission, 'deny')
    assert.ok((await pool.query('SELECT "lastUsedAt" FROM personal_access_tokens WHERE id=$1', [token.id])).rows[0].lastUsedAt)
  })
  await t.test('member token cannot use the admin write; token cannot cross workspace', async () => {
    assert.equal((await call(memberToken.token)).status, 200)
    assert.equal((await call(memberToken.token, ws.id, 'POST')).status, 403)
    assert.equal((await call(token.token, other.id)).status, 403)
  })
  await t.test('workspace resolver uses token workspace over cookie and refuses explicit mismatch', async () => {
    const result = await fetch(`${origin}/api/workspace?`, { headers: { authorization: `Bearer ${token.token}`, cookie: 'mikka-workspace=elsewhere' } })
    assert.equal(result.status, 200)
    const data = await result.json()
    assert.equal(data.workspace.id, ws.id)
    assert.deepEqual(data.choices.map((choice: { id: string }) => choice.id), [ws.id])
    const switcher = await fetch(`${origin}/api/workspace/switcher`, { headers: { authorization: `Bearer ${token.token}`, cookie: 'other-browser-account' } })
    assert.equal(switcher.status, 200)
    const switched = await switcher.json()
    assert.equal(switched.currentAccountId, owner)
    assert.deepEqual(switched.accounts.map((account: { id: string }) => account.id), [owner])
    assert.deepEqual(switched.accounts[0].choices.map((choice: { id: string }) => choice.id), [ws.id])
    assert.equal((await fetch(`${origin}/api/workspace?workspace=${other.id}`, { headers: { authorization: `Bearer ${token.token}` } })).status, 403)
  })
  await t.test('derived Bot/team scopes, group listing/creation and search stay in the token workspace', async () => {
    const request = (path: string, method = 'GET', body?: unknown) => fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token.token}`, origin, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    assert.equal((await request(`/api/bots/${ownBot}/definition?view=history`)).status, 200)
    assert.equal((await request(`/api/bots/${otherBot}/definition?view=history`)).status, 404)
    assert.equal((await request(`/api/bots/${otherBot}/definition`, 'POST', {})).status, 404)
    assert.equal((await request(`/api/teams/${ownTeam.id}/members`)).status, 200)
    assert.equal((await request(`/api/teams/${otherTeam.id}/members`)).status, 403)
    const listed = await request('/api/conversations')
    assert.equal(listed.status, 200)
    assert.deepEqual((await listed.json()).conversations.map((group: { id: string }) => group.id), [groups[0]])
    assert.equal((await request(`/api/conversations?workspaceId=${other.id}`)).status, 404)
    assert.equal((await request('/api/conversations', 'POST', { workspaceId: other.id, title: 'Must not create', members: [] })).status, 404)
    assert.equal((await request(`/api/search?source=tasks&q=fixture&workspaceId=${other.id}`)).status, 403)
  })
  await t.test('task lookups by id stay in the token workspace', async () => {
    const ownIssue = randomUUID(), otherIssue = randomUUID()
    for (const [issueId, workspaceId, teamId] of [[ownIssue, ws.id, ownTeam.id], [otherIssue, other.id, otherTeam.id]]) {
      await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,scope) VALUES ($1,$2,$3,'Task','{"type":"doc"}','todo','normal','workspace')`, [issueId, owner, workspaceId])
      await pool.query('INSERT INTO mikka_team_issues ("issueId","teamId","workspaceId","userId") VALUES ($1,$2,$3,$4)', [issueId, teamId, workspaceId, owner])
    }
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${origin}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token.token}`, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, error: (await response.json()).error }
    }
    const url = 'https://github.com/example/repo/pull/1'
    // Visible task without that PR linked: the lookup passed; another workspace's task is not found.
    assert.deepEqual(await post('/api/github/pull-request-status', { issueId: ownIssue, url }), { status: 404, error: 'githubPullRequestNotLinked' })
    assert.deepEqual(await post('/api/github/pull-request-status', { issueId: otherIssue, url }), { status: 404, error: 'issueNotFound' })
    // Visible task without a bot runtime: 409; another workspace's task: 404.
    assert.equal((await post(`/api/computer-runs/${ownBot}`, { issueId: ownIssue, harness: 'codex' })).status, 409)
    assert.deepEqual(await post(`/api/computer-runs/${ownBot}`, { issueId: otherIssue, harness: 'codex' }), { status: 404, error: 'Task unavailable' })
  })
  await t.test('mobile business APIs use the PAT owner and bound Bot workspace without a cookie session', async () => {
    const callMobile = (path: string, body?: unknown) => fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token.token}`, origin, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    assert.equal((await callMobile('/api/mobile/tasks')).status, 200)
    assert.equal((await callMobile(`/api/mobile/chat?bot=${ownBot}`)).status, 200)
    assert.equal((await callMobile(`/api/mobile/chat?bot=${otherBot}`)).status, 404)
    // The app's paged reads (#1408): an older page, what is new since the last read, and a malformed window.
    const first = await (await callMobile(`/api/mobile/chat?bot=${ownBot}`)).json() as { continuation: { after: number; cursor: number; prefix: string } }
    assert.equal((await callMobile(`/api/mobile/chat?bot=${ownBot}&through=1`)).status, 200)
    assert.equal((await callMobile(`/api/mobile/chat?bot=${ownBot}&after=${first.continuation.after}&cursor=${first.continuation.cursor}&prefix=${first.continuation.prefix}`)).status, 200)
    assert.equal((await callMobile(`/api/mobile/chat?bot=${ownBot}&after=1&cursor=1&prefix=nothex`)).status, 400)
    assert.equal((await callMobile(`/api/mobile/chat?bot=${otherBot}&through=1`)).status, 404)
    assert.equal((await callMobile('/api/mobile/chat', { text: 'retired PAT message', botId: ownBot })).status, 410)
    const messages = (await pool.query(`SELECT id FROM coordinator_events WHERE "userId"=$1 AND payload->>'text'='retired PAT message'`, [owner])).rows
    assert.equal(messages.length, 0)
  })
  await t.test('stored mobile photos can be read back only by their sender', async () => {
    // The smallest valid PNG (1×1), as the app sends a photo.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const dataUrl = `data:image/png;base64,${png}`
    const callMobile = (path: string, body?: unknown) => fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token.token}`, origin, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const own = randomUUID(), others = randomUUID()
    const photoMessage = { role: 'user', content: [{ type: 'text', text: '' }, { type: 'file', data: dataUrl, mediaType: 'image/png' }] }
    await pool.query(`INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,$3,9001,$4),($5,$6,NULL,9001,$4)`, [own, owner, ownBot, photoMessage, others, member])
    const photo = await callMobile(`/api/mobile/chat/image?message=${own}&index=0`)
    assert.equal(photo.status, 200)
    assert.equal(photo.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), Buffer.from(png, 'base64'))
    assert.equal((await callMobile(`/api/mobile/chat/image?message=${own}&index=1`)).status, 404)
    assert.equal((await callMobile(`/api/mobile/chat/image?message=${others}&index=0`)).status, 404)
    const chat = await (await callMobile(`/api/mobile/chat?bot=${ownBot}`)).json() as { items: { images?: number; text: string }[] }
    assert.ok(chat.items.some(item => item.images === 1))
    assert.ok(!JSON.stringify(chat).includes(png))
  })
  await t.test('the existing browser issue fetcher ignores the SWR cache-key argument', async () => {
    const { actAs } = await import('../lib/acting-user')
    const { listIssues } = await import('../app/actions/issues')
    const listed = await actAs(owner, () => Reflect.apply(listIssues, undefined, [['issues', owner]]))
    assert.ok(Array.isArray(listed))
  })
  await t.test('PAT support stays on API adapters, without authorizing general server actions', async () => {
    currentHeaders = new Headers({ authorization: `Bearer ${token.token}` })
    assert.equal(await (await import('../lib/session')).getSession(), null)
  })
  await t.test('audience: legacy tokens cannot enter v1; scoped tokens cannot enter legacy routes', async () => {
    const { DEFAULT_API_SCOPES } = await import('../lib/tokens/format')
    const legacy = await store.createLegacyPersonalAccessToken(owner, ws.id, { name: 'Legacy audience test' })
    const v1 = await store.createPersonalAccessToken(owner, ws.id, { name: 'v1 audience test', scopes: DEFAULT_API_SCOPES })
    const legacyHeaders = new Headers({ authorization: `Bearer ${legacy.token}` })
    const v1Headers = new Headers({ authorization: `Bearer ${v1.token}` })
    assert.equal(await getApiSession({ headers: legacyHeaders, audience: 'v1' }), null)
    assert.equal(await getApiSession({ headers: v1Headers }), null)
    assert.equal((await getApiSession({ headers: legacyHeaders }))?.tokenId, legacy.id)
    const v1Session = await getApiSession({ headers: v1Headers, audience: 'v1' })
    assert.equal(v1Session?.tokenId, v1.id)
    assert.deepEqual(v1Session?.tokenScopes, [...DEFAULT_API_SCOPES])
    assert.notEqual((await call(v1.token)).status, 200, 'a v1 token cannot use a legacy route')
  })

  await t.test('bad, expired and revoked PATs fail and never fall back to a browser cookie', async () => {
    const before = cookieReads
    for (const invalid of ['mkp_invalid', 'mkp_' + 'A'.repeat(43)]) {
      assert.equal(await getApiSession({ headers: new Headers({ authorization: `Bearer ${invalid}`, cookie: 'valid-browser-cookie' }) }), null)
    }
    assert.equal(cookieReads, before)
    const expired = await store.createLegacyPersonalAccessToken(owner, ws.id, { name: 'Expired API test' })
    await pool.query('UPDATE personal_access_tokens SET "createdAt"=now()-interval \'2 minutes\', "expiresAt"=now()-interval \'1 minute\' WHERE id=$1', [expired.id])
    assert.equal((await call(expired.token)).status, 401)
    await store.revokePersonalAccessToken(owner, ws.id, { id: token.id })
    assert.equal((await call(token.token)).status, 401)
  })
  await t.test('suspended membership invalidates a still-live token', async () => {
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, member])
    assert.equal((await call(memberToken.token)).status, 401)
  })
})
