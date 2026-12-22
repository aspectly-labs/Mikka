import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { SpanKind, context as traceContext, trace } from '@opentelemetry/api'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedBot, seedIssue, seedPersonalWorkspace, seedRun, seedTeam, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { measured, readMetrics } from './helpers/read-metrics'

type ReadOptions = { bearer?: string | null; workspaceId?: string | null; cookie?: string; headers?: Record<string, string>; method?: string; body?: unknown }

const sqlState = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined
  if ('code' in error && typeof error.code === 'string') return error.code
  return 'cause' in error ? sqlState(error.cause) : undefined
}

test('mobile task endpoints with real task ACL, current workspace membership and run history', { skip: !dbUrl, timeout: 120_000 }, async t => {
  // workspace-admin-db validates loopback *_e2e and identical APP/WS targets.
  // Bind both canonical pools before importing any production runtime module.
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const app = new Pool({ connectionString: dbUrl, max: 1, connectionTimeoutMillis: 3000 })
  const workspace = new Pool({ connectionString: dbUrl, max: 1, connectionTimeoutMillis: 3000 })
  const globals = globalThis as unknown as { mikkaPool?: Pool; workspacePool?: Pool }
  const previous = { app: globals.mikkaPool, workspace: globals.workspacePool }
  const environment = { MIKKA_EDITION: process.env.MIKKA_EDITION, BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET, WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY,
    MIKKA_PUBLIC_POSTHOG_KEY: process.env.MIKKA_PUBLIC_POSTHOG_KEY, NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY }
  const origin = 'http://localhost:3100'
  Object.assign(process.env, { MIKKA_EDITION: 'cloud', BETTER_AUTH_URL: origin, MIKKA_PUBLIC_POSTHOG_KEY: '', NEXT_PUBLIC_POSTHOG_KEY: '',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'), WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  globals.mikkaPool = app; globals.workspacePool = workspace
  const users: string[] = []
  t.after(async () => {
    try {
      if (users.length) {
        await pool.query('delete from user_schedules where owner_id=any($1::text[])', [users])
        await pool.query('delete from artifacts where "userId"=any($1::text[])', [users])
        await pool.query('delete from agent_runs where "userId"=any($1::text[])', [users])
        await pool.query('delete from issues where "userId"=any($1::text[])', [users])
        await pool.query('delete from bots where "ownerId"=any($1::text[])', [users])
        await pool.query('delete from issue_prefixes where "userId"=any($1::text[])', [users])
        await workspace.query('delete from mikka_workspaces where "userId"=any($1::text[])', [users])
        await pool.query('delete from "user" where id=any($1::text[])', [users])
      }
    } finally {
      mock.restoreAll()
      globals.mikkaPool = previous.app; globals.workspacePool = previous.workspace
      await Promise.all([app.end(), workspace.end(), pool.end()])
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
  const context = await import('../apps/api/src/context')
  // The ordinary API framework adapters supply request-local headers, cookies,
  // translations and after-work. Authentication and authorization stay real.
  mock.module('@/lib/server-runtime/headers', { namedExports: await import('../lib/server-runtime/headers') })
  mock.module('@/lib/intl/i18n-server', { namedExports: await import('../lib/intl/i18n-server') })
  mock.module('@/lib/server-runtime/server', { namedExports: await import('../lib/server-runtime/server') })
  // Observe the desktop-only registries without replacing their real DB behavior.
  const projects = await import('../app/actions/projects')
  const labels = await import('../lib/issue-property-choices')
  const listProjects = mock.fn(projects.listWorkspaceProjects)
  const listLabels = mock.fn(labels.issuePropertyChoices)
  mock.module('@/app/actions/projects', { namedExports: { ...projects, listWorkspaceProjects: listProjects } })
  mock.module('@/lib/issue-property-choices', { namedExports: { ...labels, issuePropertyChoices: listLabels } })
  const { auth } = await import('../lib/auth')
  const { GET, PATCH } = await import('../app/api/mobile/tasks/[id]/route')
  const { POST: comment } = await import('../app/api/mobile/tasks/[id]/comments/route')
  const { GET: list } = await import('../app/api/mobile/tasks/route')
  const { newestTaskRuns } = await import('../lib/task-block-runs')
  const owner = await seedUser(pool, 'owner'); users.push(owner)
  const other = await seedUser(pool, 'other'); users.push(other)
  const own = { id: await seedPersonalWorkspace(workspace, owner) }
  const teamWorkspace = await seedWorkspace(workspace, owner, [{ userId: owner, role: 'admin' }, { userId: other, role: 'member' }])
  await workspace.query(`update mikka_workspaces set "createdAt"=case when id=$1 then '2026-10-19T00:00:00Z'::timestamptz else '2026-10-25T00:00:00Z'::timestamptz end where id=any($2)`, [teamWorkspace.id, [teamWorkspace.id, own.id]])
  const secondWorkspace = await seedWorkspace(workspace, owner, [{ userId: owner, role: 'admin' }])
  const team = await seedTeam(workspace, teamWorkspace.id, owner)
  const workspaceTask = async (workspaceId = teamWorkspace.id, linked = true) => {
    const id = await seedIssue(pool, owner, workspaceId)
    if (linked) {
      assert.equal(workspaceId, teamWorkspace.id)
      await workspace.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [id, team.id, workspaceId, owner])
    }
    return id
  }
  const issueId = await workspaceTask()
  await pool.query(`update issues set title='Full title',"shortTitle"='Short title',"shortTitleFrom"='Full title',content=$2,"createdAt"='2026-01-01T00:00:00Z' where id=$1`, [issueId, { type: 'doc', attrs: { mikka: { pullRequests: [{ url: 'https://github.com/acme/app/pull/1', state: 'open' }] } }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Description' }] }] }])
  const bot = await seedBot(pool, teamWorkspace.id, owner, 'Dispatcher'), agent = await seedAgent(pool, owner)
  const first = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot, issueId, status: 'failed' })
  const latest = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot, issueId })
  await pool.query(`update agent_runs set "createdAt"='2026-01-02T00:00:00Z',"threadReplacedBy"=$2,error='PRIVATE_RAW_ERROR' where id=$1`, [first, latest])
  await pool.query(`update agent_runs set "createdAt"=now(),outcome='idle',"agentDefinition"='{"harness":"codex","model":"fixture-model","modelDispatch":{"location":"cloud"}}' where id=$1`, [latest])
  const noRun = await workspaceTask()
  const schedule = randomUUID()
  await pool.query(`insert into user_schedules (id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status,next_at) values ($1,$2,$3,$4,$5,$6,$7,$7,'active','2030-01-01T09:00:00Z')`, [schedule, owner, teamWorkspace.id, bot, randomUUID(), randomUUID(), { title: 'Daily task', timezone: 'UTC', timing: { kind: 'daily', time: '09:00', fold: 'earlier', gap: 'skip' }, task: { kind: 'issue_snapshot', issueId: noRun }, misfire: 'skip', maxLatenessMinutes: 60 }])
  await pool.query(`insert into run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest") values ($1,$2,$3,'https://github.com/acme/app','github.com/acme/app','published',$4)`, [latest, owner, issueId, { url: 'https://github.com/acme/app/pull/42', state: 'open' }])
  const personalTask = await seedIssue(pool, owner, own.id)
  const unlinkedTask = await workspaceTask(teamWorkspace.id, false)
  const secondTask = await workspaceTask(secondWorkspace.id, false)
  const personalBot = await seedBot(pool, own.id, owner, 'Personal dispatcher')
  const secondBot = await seedBot(pool, secondWorkspace.id, owner, 'Second dispatcher')
  const personalRun = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: own.id, botId: personalBot, issueId: personalTask })
  const secondRun = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: secondWorkspace.id, botId: secondBot, issueId: secondTask })
  await pool.query(`insert into user_schedules (id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status,next_at) values ($1,$2,$3,$4,$5,$6,$7,$7,'active','2030-01-01T10:00:00Z')`, [randomUUID(), owner, own.id, personalBot, randomUUID(), randomUUID(), { title: 'Personal daily task', timezone: 'UTC', timing: { kind: 'daily', time: '10:00', fold: 'earlier', gap: 'skip' }, task: { kind: 'issue_snapshot', issueId: personalTask }, misfire: 'skip', maxLatenessMinutes: 60 }])
  const artifactIds: string[] = []
  for (const [workspaceId, taskId, runId] of [[own.id, personalTask, personalRun], [teamWorkspace.id, issueId, latest], [secondWorkspace.id, secondTask, secondRun]]) {
    const id = randomUUID(); artifactIds.push(id)
    await pool.query(`insert into artifacts(id,"userId","workspaceId",kind,title,"issueId","runId") values($1,$2,$3,'html','Mobile task fixture',$4,$5)`, [id, owner, workspaceId, taskId, runId])
  }
  const authContext = await auth.$context
  const native = await authContext.internalAdapter.createSession(owner); assert.ok(native)
  const peer = await authContext.internalAdapter.createSession(other); assert.ok(peer)
  const signature = createHmac('sha256', authContext.secret).update(native.token).digest('base64')
  const cookie = authContext.authCookies.sessionToken.name + '=' + encodeURIComponent(native.token + '.' + signature)
  const { createLegacyPersonalAccessToken, revokePersonalAccessToken } = await import('../lib/tokens/store')
  const pat = await createLegacyPersonalAccessToken(owner, teamWorkspace.id, { name: 'Mobile task isolated fixture', expiresAt: null })
  const teamSelection = { workspaceId: teamWorkspace.id }
  const run = async <T>(path: string, handler: (request: Request) => Promise<T>, options: ReadOptions = {}) => {
    const bearer = options.bearer === undefined ? native.token : options.bearer
    const selection = options.workspaceId
    const req = new Request(origin + '/mikka' + path, { method: options.method, body: options.body === undefined ? undefined : JSON.stringify(options.body), headers: {
      'x-mikka-locale': 'en', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(selection ? { 'x-mikka-workspace-id': selection } : {}), ...(options.cookie ? { cookie: options.cookie } : {}),
      ...options.headers,
    } })
    const scope = context.createRequestScope(req)
    try { return await context.runRequestScope(scope, () => handler(req)) }
    finally { await scope.after.finish() }
  }
  // Web actions called directly (a web editor, task creation) need the same request-local adapters.
  const scoped = async <T>(fn: () => Promise<T>) => {
    const scope = context.createRequestScope(new Request(origin + '/mikka/', { headers: { 'x-mikka-locale': 'en' } }))
    try { return await context.runRequestScope(scope, fn) }
    finally { await scope.after.finish() }
  }
  const request = (id: string, options?: ReadOptions) => run('/api/mobile/tasks/' + id, req => GET(req, { params: Promise.resolve({ id }) }), options)
  const listRequest = (options?: ReadOptions) => run('/api/mobile/tasks', list, options)
  const { GET: readThreadArtifacts } = await import('../app/api/mobile/threads/[id]/artifacts/route')
  const threadArtifacts = (id: string, options?: ReadOptions) => run('/api/mobile/threads/' + id + '/artifacts', req => readThreadArtifacts(req, { params: Promise.resolve({ id }) }), options)
  const persisted = async () => (await pool.query(`select
    (select coalesce(jsonb_agg(jsonb_build_array(id,"workspaceId","ownershipState",status,title) order by id),'[]') from issues where "userId"=$1) as tasks,
    (select coalesce(jsonb_agg(jsonb_build_array(id,"workspaceId","issueId","botId",status) order by id),'[]') from agent_runs where "userId"=$1) as runs,
    (select coalesce(jsonb_agg(jsonb_build_array(id,"workspaceId","issueId","runId") order by id),'[]') from artifacts where "userId"=$1) as artifacts,
    (select coalesce(jsonb_agg(jsonb_build_array(id,workspace_id,status,next_at) order by id),'[]') from user_schedules where owner_id=$1) as schedules`, [owner])).rows[0]

  await t.test('an authorized task owner label follows its member or admitted Agent, with no private run access for the teammate', async () => {
    const task = await workspaceTask()
    const delegate = { kind: 'agent', id: randomUUID(), name: 'Builder', image: null }
    const member = { kind: 'member', id: owner, name: 'Task owner', image: null }
    async function setOwner(assignee: typeof member | null) {
      const content = { type: 'doc', attrs: { mikka: { delegate, assignee } } }
      await pool.query('UPDATE issues SET content=$2 WHERE id=$1', [task, JSON.stringify(content)])
    }
    try {
      await setOwner(null)
      assert.deepEqual((await (await request(task)).json()).task.workOwner, { kind: 'agent', name: 'Builder' })
      assert.deepEqual((await (await request(task, { bearer: peer.token, workspaceId: teamWorkspace.id })).json()).task.workOwner, { kind: 'agent', name: 'Builder' })
      assert.equal((await request(task, { bearer: peer.token, workspaceId: secondWorkspace.id })).status, 404)
      await setOwner(member)
      assert.deepEqual((await (await request(task)).json()).task.workOwner, { kind: 'member', name: 'Task owner' })
    } finally {
      await pool.query('DELETE FROM issues WHERE id=$1', [task])
    }
  })

  await t.test('the versioned work request returns task state, readable PRs and chat links in one owner-authorized detail', async () => {
    const load = (options?: ReadOptions) => run('/api/mobile/tasks/' + issueId + '?work=1', req => GET(req, { params: Promise.resolve({ id: issueId }) }), options)
    const child = await workspaceTask()
    const foreign = await workspaceTask(secondWorkspace.id, false)
    const childContent = { type: 'doc', attrs: { mikka: { parentId: issueId } } }
    await pool.query('update issues set content=$1 where id=any($2::uuid[])', [childContent, [child, foreign]])
    const response = await load()
    assert.equal(response.status, 200)
    const detail = await response.json()
    assert.equal(detail.work.version, 1)
    assert.deepEqual(detail.work.pullRequests, [{ url: 'https://github.com/acme/app/pull/1', state: 'open' }])
    assert.deepEqual(detail.work.linkedChats, [])
    assert.deepEqual(detail.work.connections.map((row: { id: string; kinds: string[] }) => [row.id, row.kinds]), [[child, ['child']]])
    const ownedThread = detail.work.conversations.find((row: { id: string }) => row.id === latest)
    assert.ok(ownedThread?.detail?.name)
    assert.equal(ownedThread.detail.observedModel, null, 'a requested model must not stand in for the observed model')
    const teammate = await load({ bearer: peer.token, workspaceId: teamWorkspace.id })
    assert.equal(teammate.status, 200)
    const peerWork = (await teammate.json()).work
    assert.ok(peerWork.conversations.some((row: { id: string }) => row.id === latest))
    assert.ok(peerWork.conversations.every((row: { detail: unknown }) => row.detail === null), 'teammates see only the shared status')
    assert.equal(detail.task.id, issueId)
    assert.ok(Array.isArray(detail.timeline))
    assert.equal((await load({ bearer: null })).status, 401)
    assert.equal((await load({ bearer: peer.token, workspaceId: secondWorkspace.id })).status, 404)
    await pool.query('delete from issues where id=any($1::uuid[])', [[child, foreign]])
  })
  await t.test('native archive days persist across settings and Bot rows for the authenticated owner only', async () => {
    const { GET: directory } = await import('../app/api/mobile/conversations/route')
    const { GET: preference, PATCH: update } = await import('../app/api/mobile/preferences/route')
    const { readPreferences } = await import('../lib/preferences')
    const pref = '/api/mobile/preferences'
    const selected = teamWorkspace.id
    const readPreference = (options?: ReadOptions) => run(pref, preference, options)
    const setDays = (days: number, options?: ReadOptions) => run(pref, request => update(new Request(request, {
      method: 'PATCH', headers: { ...Object.fromEntries(request.headers), 'content-type': 'application/json' },
      body: JSON.stringify({ archiveIdleAfterDays: days }),
    })), options)
    const rows = (archived: boolean, botId: string = bot, options?: ReadOptions) => run(
      '/api/mobile/conversations?' + new URLSearchParams({ workspaceId: selected, archived: String(archived), botId }),
      directory, { workspaceId: selected, ...options },
    )
    const ids = async (archived: boolean, botId: string = bot, options?: ReadOptions) => {
      const response = await rows(archived, botId, options)
      assert.equal(response.status, 200)
      return (await response.json()).items.map((row: { id: string }) => row.id)
    }
    const idle = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: selected, botId: bot, status: 'succeeded' })
    await pool.query(`UPDATE agent_runs SET "createdAt"=now()-interval '9 days',"updatedAt"=now()-interval '9 days' WHERE id=$1`, [idle])
    const ownDays = (await (await readPreference()).json()).archiveIdleAfterDays
    const otherDays = (await (await readPreference({ bearer: peer.token })).json()).archiveIdleAfterDays
    assert.equal(ownDays, 30)
    assert.equal(otherDays, 30)
    assert.equal((await readPreference({ bearer: null })).status, 401)
    try {
      assert.equal((await setDays(7)).status, 200)
      assert.equal((await (await readPreference()).json()).archiveIdleAfterDays, 7)
      assert.equal((await pool.query(`SELECT "archiveIdleAfterDays" FROM user_preferences WHERE "userId"=$1`, [owner])).rows[0].archiveIdleAfterDays, 7)
      assert.equal((await readPreferences(owner)).archiveIdleAfterDays, 7)
      assert.ok((await ids(true)).includes(idle))
      assert.ok(!(await ids(false)).includes(idle))
      assert.ok(!(await ids(true, secondBot)).includes(idle))
      assert.ok(!(await ids(true, bot, { bearer: peer.token })).includes(idle))
      assert.equal((await (await readPreference({ bearer: peer.token })).json()).archiveIdleAfterDays, otherDays)
      assert.equal((await rows(true, bot, { workspaceId: secondWorkspace.id })).status, 403)
      assert.equal((await setDays(7, { bearer: null })).status, 401)
      assert.equal((await setDays(1)).status, 400)
      assert.equal((await (await readPreference()).json()).archiveIdleAfterDays, 7)
      assert.equal((await setDays(0)).status, 200)
      assert.equal((await readPreferences(owner)).archiveIdleAfterDays, 0)
      assert.equal((await (await readPreference()).json()).archiveIdleAfterDays, 0)
      assert.ok((await ids(false)).includes(idle))
      assert.ok(!(await ids(true)).includes(idle))
    } finally {
      assert.equal((await setDays(ownDays)).status, 200)
      await pool.query('DELETE FROM agent_runs WHERE id=$1', [idle])
    }
  })
  await t.test('the native Bot detail ranks eight of fifty conversations, distinguishes overflow and enforces the workspace and owner', async () => {
    const { GET: directory } = await import('../app/api/mobile/conversations/route')
    const childBot = await seedBot(pool, teamWorkspace.id, owner)
    const ids = Array.from({ length: 50 }, () => randomUUID())
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId","botId",status,title,"titleSource","createdAt","updatedAt","conversationPinnedAt","conversationArchivedAt")
      SELECT id,$2,$3,$4,$5,CASE n WHEN 7 THEN 'waiting_input' WHEN 3 THEN 'running' ELSE 'succeeded' END,
        'Bot conversation '||n,'manual',now()-n*interval '1 hour',now()-n*interval '1 hour',
        CASE WHEN n=48 THEN now() END,CASE WHEN n=1 THEN now() END
      FROM unnest($1::uuid[]) WITH ORDINALITY input(id,n)`, [ids, owner, teamWorkspace.id, agent, childBot])
    const read = (options?: ReadOptions, id: string = childBot) => run('/api/mobile/conversations?' + new URLSearchParams({
      view: 'botChildren', workspaceId: teamWorkspace.id, botId: id,
    }), directory, { workspaceId: teamWorkspace.id, ...options })
    try {
      const { changeThreadRead } = await import('../lib/thread-reads')
      // Eleven marked roots include one archived row and several outside the visible eight.
      for (const runId of ids.slice(0, 11)) {
        assert.equal(await changeThreadRead(owner, teamWorkspace.id, { action: 'unread', runId }), true)
      }
      const response = await read()
      assert.equal(response.status, 200)
      const group = await response.json()
      assert.equal(group.unreadCount, 10)
      const { GET: home } = await import('../app/api/mobile/home/route')
      const homeResponse = await run('/api/mobile/home', home, { workspaceId: teamWorkspace.id })
      assert.equal(homeResponse.status, 200)
      const homeData = await homeResponse.json()
      assert.equal(homeData.workspace.id, teamWorkspace.id)
      assert.equal(homeData.bots.find((entry: { id: string }) => entry.id === childBot)?.unreadCount, 10)
      assert.equal(group.workspaceId, teamWorkspace.id)
      assert.equal(group.botId, childBot)
      assert.equal(group.more, true)
      assert.deepEqual(group.items.map((row: { id: string }) => row.id), [47, 6, 2, 1, 3, 4, 5, 7].map(index => ids[index]))
      const memberGroup = await (await read({ bearer: peer.token })).json()
      assert.deepEqual(memberGroup.items, [])
      assert.equal(memberGroup.unreadCount, 0)
      assert.deepEqual((await (await read({}, secondBot)).json()).items, [])
      assert.equal((await read({ workspaceId: secondWorkspace.id })).status, 403)
      assert.equal((await read({ bearer: null })).status, 401)
      assert.equal((await read({}, 'invalid')).status, 422)
      await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=now() WHERE id=ANY($1::uuid[])', [ids.slice(3)])
      const remainder = await (await read()).json()
      assert.equal(remainder.more, false)
      assert.equal(remainder.unreadCount, 2)
      assert.deepEqual(remainder.items.map((row: { id: string }) => row.id), [ids[2], ids[1]])
    } finally {
      await pool.query('DELETE FROM agent_runs WHERE id=ANY($1::uuid[])', [ids])
      await pool.query('DELETE FROM bots WHERE id=$1', [childBot])
    }
  })
  await t.test('the native PR directory filters canonical publications with the requested workspace and authenticated reader', async () => {
    const { GET: directory } = await import('../app/api/mobile/conversations/route')
    const read = (space: string, filter: string, options?: ReadOptions) =>
      run(`/api/mobile/conversations?workspaceId=${space}&archived=any&pullState=${filter}`, directory, { workspaceId: space, ...options })
    const allowed = await read(teamWorkspace.id, 'open')
    assert.equal(allowed.status, 200)
    const page = await allowed.json()
    assert.ok(page.items.some((row: { id: string; pulls: { url: string }[] }) =>
      row.id === latest && row.pulls.some(pull => pull.url === 'https://github.com/acme/app/pull/42')))
    const closed = await read(teamWorkspace.id, 'closed')
    assert.equal(closed.status, 200)
    assert.deepEqual((await closed.json()).items, [])
    const member = await read(teamWorkspace.id, 'linked', { bearer: peer.token })
    assert.equal(member.status, 200)
    assert.deepEqual((await member.json()).items, [])
    assert.equal((await read(teamWorkspace.id, 'invented')).status, 422)
    assert.equal((await read(teamWorkspace.id, 'linked', { bearer: null })).status, 401)
    assert.equal((await read(teamWorkspace.id, 'linked', { workspaceId: secondWorkspace.id })).status, 403)
  })
  await t.test('a verified Factory PR identifies its conversation for the owner while a teammate sees only the shared work', async () => {
    const factoryId = randomUUID(), attempt = randomUUID(), source = randomUUID()
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      await tx.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
        VALUES($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Native pull request fixture"}')`, [source, owner, bot, issueId])
      await tx.query(`INSERT INTO factory_tasks(id,"userId","botId","issueId","sourceEventId","scopeVersion",route,stage,status,"attemptId",reason)
        SELECT $1,$2,$3,$4,$5,"scopeVersion",'{}','execute','passed',$6,'Native work fixture' FROM issues WHERE id=$4`, [factoryId, owner, bot, issueId, source, attempt])
      await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
        VALUES($1,$2,'execute',1,1,'passed',$3,'Native work fixture')`, [attempt, factoryId, latest])
      await tx.query('COMMIT')
    } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
    try {
      const load = (options?: ReadOptions) => run('/api/mobile/tasks/' + issueId + '?work=1', req => GET(req, { params: Promise.resolve({ id: issueId }) }), options)
      const response = await load()
      assert.equal(response.status, 200)
      const ownerWork = (await response.json()).work
      assert.equal(ownerWork.pullRequests.find((pull: { url: string }) => pull.url.endsWith('/42'))?.sourceConversationId, latest)
      assert.ok(!('sourceConversationId' in ownerWork.pullRequests.find((pull: { url: string }) => pull.url.endsWith('/1'))))
      const peerResponse = await load({ bearer: peer.token, workspaceId: teamWorkspace.id })
      assert.equal(peerResponse.status, 200)
      const peerWork = (await peerResponse.json()).work
      assert.ok(peerWork.pullRequests.every((pull: { sourceConversationId?: string }) => !pull.sourceConversationId))
      // The thread's Artifact segment on iOS: the task's conversation lists the whole Factory task's PRs and its own documents.
      const shown = await threadArtifacts(latest, { workspaceId: teamWorkspace.id })
      assert.equal(shown.status, 200)
      const groups = (await shown.json()).groups
      assert.deepEqual(groups.pullRequests.map((pull: { url: string }) => pull.url).sort(), ['https://github.com/acme/app/pull/1', 'https://github.com/acme/app/pull/42'])
      assert.deepEqual(groups.reports.map((item: { artifactId: string; kind: string }) => [item.artifactId, item.kind]), [[artifactIds[1], 'html']])
      assert.equal((await threadArtifacts(latest, { bearer: peer.token, workspaceId: teamWorkspace.id })).status, 404, 'another person never reads the thread\'s Artifacts')
      assert.equal((await threadArtifacts(latest, { workspaceId: secondWorkspace.id })).status, 404, 'another workspace reads nothing')
    } finally {
      await pool.query('DELETE FROM factory_tasks WHERE id=$1 AND "userId"=$2', [factoryId, owner])
      await pool.query('DELETE FROM coordinator_events WHERE id=$1 AND "userId"=$2', [source, owner])
    }
  })
  await t.test('a thread without a task lists its own runs\' evidence for its owner only, in its own workspace', async () => {
    const thread = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot })
    const capture = randomUUID(), document = randomUUID()
    await pool.query(`INSERT INTO run_captures(id,"userId","runId",kind,"contentType",source,status,title,size,"inlineContent","storageKey",sha256)
      VALUES($1,$2,$3,'image','image/png','local','ready','Preview',4,$4,$5,'0')`, [capture, owner, thread, Buffer.from('PNG!'), 'fixture/' + capture])
    await pool.query(`insert into artifacts(id,"userId","workspaceId",kind,title,"runId") values($1,$2,$3,'markdown','Thread report',$4)`, [document, owner, teamWorkspace.id, thread])
    try {
      // The app names its workspace; without it the request reads the default (Personal) one, where this thread is not.
      assert.equal((await threadArtifacts(thread)).status, 404)
      const response = await threadArtifacts(thread, { workspaceId: teamWorkspace.id })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.count, 2)
      assert.deepEqual(body.groups.captures.map((item: { captureId: string; kind: string; webPath: string | null }) => [item.captureId, item.kind, item.webPath]), [[capture, 'image', null]])
      assert.deepEqual(body.groups.reports.map((item: { artifactId: string; kind: string; version: number }) => [item.artifactId, item.kind, item.version]), [[document, 'markdown', 1]])
      assert.deepEqual([body.groups.plans, body.groups.pullRequests], [[], []])
      assert.equal((await threadArtifacts(thread, { bearer: peer.token, workspaceId: teamWorkspace.id })).status, 404)
      assert.equal((await threadArtifacts(thread, { workspaceId: secondWorkspace.id })).status, 404)
      assert.equal((await threadArtifacts(secondRun, { workspaceId: teamWorkspace.id })).status, 404)
      assert.equal((await threadArtifacts(randomUUID(), { workspaceId: teamWorkspace.id })).status, 404)
      assert.equal((await threadArtifacts(thread, { bearer: null, workspaceId: teamWorkspace.id })).status, 401)
    } finally {
      await pool.query('DELETE FROM run_captures WHERE id=$1', [capture])
      await pool.query('DELETE FROM artifacts WHERE id=$1', [document])
      await pool.query('DELETE FROM agent_runs WHERE id=$1', [thread])
    }
  })
  await t.test('detail includes contract fields, every attempt, replacement time and creation; excludes raw errors', async () => {
    const response = await request(issueId)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
    const body = await response.json()
    assert.deepEqual(Object.keys(body).sort(), ['activity', 'live', 'task', 'timeline'])
    // A task's own title, as a person or an Agent gave it; an old stored short title is not shown.
    assert.equal(body.task.title, 'Full title')
    assert.equal(body.task.replyRunId, latest)
    assert.equal(body.task.description, 'Description')
    assert.equal(body.task.group, 'pending', 'PR metadata wins over idle')
    assert.deepEqual([body.task.state, body.task.reason, body.task.blockedBy], ['waiting', 'pr_review', null])
    assert.equal(body.task.bot.id, bot)
    assert.deepEqual(body.task.agent, { harness: 'codex', model: 'fixture-model' })
    assert.deepEqual(body.task.place, { kind: 'cloud', name: 'Cloud' })
    assert.equal(body.task.schedule, null)
    assert.deepEqual(body.live, { workspaceId: teamWorkspace.id, factoryActivityVersion: 1 })
    assert.deepEqual(body.activity.map((row: { kind: string }) => row.kind), ['attempt', 'replaced', 'attempt', 'created'])
    assert.deepEqual(body.activity.filter((row: { kind: string }) => row.kind === 'attempt').map((row: { runId: string; n: number }) => [row.runId, row.n]), [[latest, 2], [first, 1]])
    assert.equal(body.activity[0].state, 'done')
    assert.deepEqual(body.activity[0].pullRequest, { number: 42, url: 'https://github.com/acme/app/pull/42' })
    assert.equal(body.activity[2].state, 'replaced')
    assert.equal(body.activity[2].pullRequest, null)
    assert.equal(body.activity[0].group, 'waiting', 'attempts retain the five thread groups consumed by iOS')
    assert.equal(body.activity[0].createdAt, body.activity[1].createdAt)
    assert.equal(body.activity.at(-1).by, 'owner')
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_RAW_ERROR|failureDetails|"error"/)
  })
  await t.test('authorized task history, comments and replies retain their source identity and chronological order', async () => {
    const id = await workspaceTask()
    const v1 = randomUUID(), v2 = randomUUID(), threadId = 'discussion-' + randomUUID()
    const first = '2026-01-01T12:00:00.000Z', changed = '2026-01-01T12:01:00.000Z', replied = '2026-01-01T12:02:00.000Z'
    const { loadIssueDocument, upsertThreadMessage, encodedIssueDocument } = await import('../lib/task-comments/issue-document')
    const doc = loadIssueDocument(null, { type: 'doc' })
    try {
      upsertThreadMessage(doc, { threadId, messageId: 'c1', author: 'owner', authorUserId: owner, body: 'Root discussion', at: first })
      upsertThreadMessage(doc, { threadId, messageId: 'c2', author: 'owner', authorUserId: owner, body: 'A reply', at: replied })
      await pool.query('insert into issue_documents ("issueId","userId",state) values ($1,$2,$3)', [id, owner, encodedIssueDocument(doc)])
      await pool.query(`insert into issue_versions (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id,"createdAt")
        values ($1,$3,$4,1,'Before','{"type":"doc"}','todo','normal','user',$4,$5),($2,$3,$4,2,'After','{"type":"doc"}','todo','normal','user',$4,$6)`, [v1, v2, id, owner, first, changed])
      const data = await (await request(id)).json()
      assert.deepEqual(data.timeline.map((row: { id: string }) => row.id), [
        `discussion:${threadId}:c1`, `history:created-${v1}`, `history:title-${v2}`, `discussion:${threadId}:c2`,
      ])
      assert.deepEqual(data.timeline[2].event.source, { kind: 'revision', id: v2, revision: 2, runId: null })
      assert.equal(data.timeline[2].event.actor.id, owner)
      assert.equal(data.timeline[3].kind, 'reply')
      assert.equal(data.timeline[3].threadId, threadId)
      assert.equal(data.timeline[3].authorId, owner)
      assert.equal(data.task.replyRunId, null, 'a discussion does not create a runnable conversation')
      const denied = await request(id, { bearer: peer.token, workspaceId: secondWorkspace.id })
      assert.equal(denied.status, 404)
      assert.doesNotMatch(await denied.text(), /Root discussion|A reply|Before|After/)
    } finally {
      doc.destroy()
      await pool.query('delete from issue_documents where "issueId"=$1', [id])
      await pool.query('delete from issue_versions where "issueId"=$1', [id])
    }
  })
  await t.test('conversation reads keep control runs as evidence and route replies only to the latest authorized conversation', async () => {
    await pool.query("update agent_runs set kind='review' where id=$1", [latest])
    try {
      const detail = await (await request(issueId)).json()
      assert.ok(detail.activity.some((row: { runId?: string }) => row.runId === latest))
      assert.equal(detail.task.replyRunId, first)
      assert.equal((await (await request(noRun)).json()).task.replyRunId, null)
      const teammate = await (await request(issueId, { ...teamSelection, bearer: peer.token })).json()
      assert.equal(teammate.task.replyRunId, null)
    } finally { await pool.query("update agent_runs set kind='implement' where id=$1", [latest]) }
  })
  await t.test('list decorations share one batched read, cover no-thread schedules and preserve blocked', async () => {
    const measurement = await measured(() => newestTaskRuns(owner, [issueId, noRun], teamWorkspace.id))
    assert.equal(measurement.statements, 1)
    assert.equal(measurement.value.find(row => row.issueId === noRun)?.runId, null)
    const body = await (await listRequest(teamSelection)).json()
    const row = body.tasks.find((item: { id: string }) => item.id === issueId)
    assert.equal(row.group, 'pending'); assert.equal(row.bot.id, bot); assert.ok(row.createdAt)
    assert.ok(Object.hasOwn(row, 'blocked'))
    const scheduled = body.tasks.find((item: { id: string }) => item.id === noRun)
    assert.equal(scheduled.group, 'running'); assert.equal(scheduled.state, 'queued'); assert.equal(scheduled.bot, null)
    assert.equal(scheduled.schedule.label, 'Every day at 09:00')
    assert.equal(Date.parse(scheduled.schedule.nextAt), Date.parse('2030-01-01T09:00:00Z'))
    await pool.query(`update issues set status='done' where id=$1`, [issueId])
    const closed = await (await listRequest(teamSelection)).json()
    assert.equal(closed.tasks.find((item: { id: string }) => item.id === issueId).group, 'done')
    assert.equal((await (await request(issueId)).json()).task.group, 'done')
  })
  await t.test('one versioned list response includes canonical state and keeps the selected workspace boundary', async () => {
    const path = '/api/mobile/tasks?presentation=1'
    const response = await run(path, list, teamSelection)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.presentationVersion, 1)
    assert.equal(body.workspaceId, teamWorkspace.id)
    assert.equal(body.next, null)
    const visible = body.tasks.find((item: { id: string }) => item.id === issueId)
    assert.deepEqual([visible.status, visible.group, visible.bot.id], ['done', 'done', bot])
    assert.ok(body.tasks.every((item: { id: string }) => item.id !== secondTask && item.id !== personalTask))
    const first = body.tasks[0]
    const cursor = new URLSearchParams({ workspaceId: teamWorkspace.id, after: first.id, updatedAt: first.updatedAt })
    const continuation = await run(path + '&' + cursor, list, teamSelection)
    assert.equal(continuation.status, 200)
    assert.deepEqual(await continuation.json(), { ...body, tasks: body.tasks.slice(1) })
    assert.equal((await run(path, list, { bearer: peer.token, workspaceId: secondWorkspace.id })).status, 403)
    const unversioned = await (await listRequest(teamSelection)).json()
    assert.equal(unversioned.presentationVersion, undefined)
    const unversionedVisible = unversioned.tasks.find((item: { id: string }) => item.id === issueId)
    assert.equal(unversionedVisible.version, 1)
    assert.equal(unversionedVisible.primaryStatus, visible.primaryStatus)
    assert.equal(unversionedVisible.factoryStage, visible.factoryStage)
    assert.equal(unversionedVisible.runStatus, visible.runStatus)
    assert.equal(unversionedVisible.needsAction, visible.needsAction)
    assert.equal(unversionedVisible.blockedReason, visible.blockedReason)
    assert.equal(unversionedVisible.completion, visible.completion)
  })
  await t.test('a recovered native read exports only the validated past failure in a retained error span', async () => {
    const { createTracerProvider, SafeExporter } = await import('../lib/tracing/node')
    const memory = new InMemorySpanExporter()
    const provider = createTracerProvider({ exporter: new SafeExporter(memory), sampleRate: 0.000001, environment: 'dev' })
    provider.register()
    try {
      const failedTraceId = '6abe308341a942df9b952484f9179a9b'
      const report = { stage: 'list', reason: 'timeout', traceId: failedTraceId }
      const path = '/api/mobile/tasks?presentation=1'
      const send = (value: unknown, bearer?: string | null) => provider.getTracer('mobile-test').startActiveSpan('GET /api/mobile/tasks', { kind: SpanKind.SERVER }, async span => {
        try {
          return await run(path, list, { ...teamSelection, bearer, headers: {
            'x-mikka-client-kind': 'mobile', 'x-mikka-app-version': '1.0.0',
            'x-mikka-task-refresh-failure': JSON.stringify(value),
          } })
        } finally { span.end() }
      })
      assert.equal((await send(report)).status, 200)
      assert.equal((await send({ ...report, error: 'private response text' })).status, 200)
      assert.equal((await send(report, null)).status, 401)
      await provider.forceFlush()
      const failures = memory.getFinishedSpans().filter(span => span.name === 'mobile.tasks.refresh.failure')
      assert.equal(failures.length, 1)
      const { attributes } = failures[0]!
      assert.equal(attributes['mikka.task_refresh.client_stage'], 'list')
      assert.equal(attributes['mikka.task_refresh.reason'], 'timeout')
      assert.equal(attributes['mikka.task_refresh.failed_trace_id'], failedTraceId)
      assert.equal(attributes['mikka.app.version'], '1.0.0')
      assert.doesNotMatch(JSON.stringify(attributes), /private response text/)
    } finally {
      await provider.shutdown()
      trace.disable()
      traceContext.disable()
    }
  })
  await t.test('without a thread, flags and dependencies preserve todo with matching reasons and visible identifiers', async () => {
    await pool.query(`update user_schedules set status='cancelled',next_at=null where id=$1`, [schedule])
    try {
    const groups = async () => {
      const listBody = await (await listRequest(teamSelection)).json()
      const row = listBody.tasks.find((item: { id: string }) => item.id === noRun)
      const detail = await (await request(noRun)).json()
      for (const field of ['state', 'reason', 'blockedBy', 'group']) assert.equal(row[field], detail.task[field], `list/detail ${field}`)
      return [row.group, detail.task.group, row.reason, row.blockedBy]
    }
    const metadata = async (value: unknown) => pool.query('update issues set content=$2 where id=$1', [noRun, { type: 'doc', attrs: { mikka: value } }])
    await metadata({ block: { blocked: true, runId: null } })
    assert.deepEqual(await groups(), ['todo', 'todo', 'flagged', null])
    await pool.query(`update issues set status='done' where id=$1`, [noRun])
    assert.deepEqual(await groups(), ['done', 'done', null, null])
    await pool.query(`update issues set status='todo' where id=$1`, [noRun])
    const blocker = await workspaceTask()
    await metadata({ blockedByIds: [blocker] })
    const identifier = (await (await request(blocker)).json()).task.identifier
    assert.ok(identifier)
    assert.deepEqual(await groups(), ['todo', 'todo', 'blocked_by', identifier])
    await pool.query(`update issues set status='done' where id=$1`, [blocker])
    assert.deepEqual(await groups(), ['todo', 'todo', null, null])
    await pool.query(`update issues set status='todo' where id=$1`, [blocker])
    await metadata({ blockedByIds: [blocker], block: { blocked: false, runId: null } })
    assert.deepEqual(await groups(), ['todo', 'todo', null, null], 'an explicitly cleared board block stays clear')
    } finally {
      await pool.query(`update user_schedules set status='active',next_at='2030-01-01T09:00:00Z' where id=$1`, [schedule])
    }
  })
  await t.test('an ungrouped Shared Task keeps its issued number and tenant without an extra naming read', async () => {
    const { setIssueTeam } = await import('../app/actions/team-relations')
    const id = await workspaceTask()
    const { rows: [original] } = await pool.query('select "issuedIdentifier","workspaceId","ownershipState",scope from issues where id=$1', [id])
    assert.equal(original.workspaceId, teamWorkspace.id)
    assert.equal(original.ownershipState, 'bound')
    assert.equal(original.scope, 'workspace')
    assert.ok(original.issuedIdentifier)
    const setTeam = async (teamId: string | null, expectedTeamId: string | null) => {
      const response = await run('/actions/team-relations/setIssueTeam', async () => Response.json(await setIssueTeam({ issueId: id, teamId, expectedTeamId })), { ...teamSelection, bearer: null, cookie })
      assert.equal((await response.json()).ok, true, 'the ordinary authenticated grouping action succeeds')
    }
    await setTeam(null, team.id)
    await pool.query('insert into issue_prefixes ("userId",prefix) values ($1,$2),($3,$4)', [owner, 'MOBI', other, 'OTHR'])
    await request(personalTask, { workspaceId: own.id })
    const warmed = await request(id)
    assert.equal(warmed.status, 200)
    assert.equal((await warmed.json()).task.identifier, original.issuedIdentifier)
    const personalRead = await measured(async () => {
      const response = await request(personalTask, { workspaceId: own.id })
      assert.equal(response.status, 200)
      return response.json()
    })
    const unlinkedRead = await measured(async () => {
      const response = await request(id)
      assert.equal(response.status, 200)
      return response.json()
    })
    assert.equal(unlinkedRead.value.task.identifier, original.issuedIdentifier)
    assert.equal(unlinkedRead.value.live.workspaceId, teamWorkspace.id, 'an absent Team link retains Shared ownership')
    assert.ok(unlinkedRead.statements <= personalRead.statements,
      'the same owner and absent Team link need no extra naming statement in a Shared Workspace')
    assert.equal((await request(id, { workspaceId: own.id })).status, 404, 'removing a Team does not move the Task to Personal')
    const member = await request(id, { bearer: peer.token })
    assert.equal(member.status, 200, 'current Shared membership retains the ungrouped Task')
    assert.equal((await member.json()).task.identifier, original.issuedIdentifier)
    await setTeam(team.id, null)
    const relinked = await request(id)
    assert.equal(relinked.status, 200)
    const relinkedBody = await relinked.json()
    assert.equal(relinkedBody.task.identifier, original.issuedIdentifier, 'reattaching a Team cannot reissue the number')
    assert.equal(relinkedBody.live.workspaceId, teamWorkspace.id, 'relinking keeps the persisted Shared workspace')
    assert.equal((await request(id, { workspaceId: own.id })).status, 404, 'a prior negative Team lookup cannot move the Task to Personal')
    assert.equal((await request(id, { workspaceId: secondWorkspace.id })).status, 404)
    const { rows: [retained] } = await pool.query('select "issuedIdentifier","workspaceId","ownershipState",scope from issues where id=$1', [id])
    assert.deepEqual(retained, original)
    t.diagnostic(JSON.stringify({ event: 'read_cache_measurement', surface: 'mobile-unlinked-task-detail', scope: 'data-read-path_not_page_http',
      personal: readMetrics(personalRead), unlinked: readMetrics(unlinkedRead) }))
  })

  await t.test('all task states/reasons are projected identically by real GET routes', async () => {
    const id = await workspaceTask()
    const runId = await seedRun(pool, { userId: owner, agentId: agent, issueId: id })
    const scenarios = [
      ['todo', 'waiting_input', null, null, null, 'waiting', 'needs_input', 'pending'],
      ['todo', 'paused', null, 'human_control', null, 'waiting', 'approval', 'pending'],
      ['review', 'succeeded', 'done', null, null, 'waiting', 'pr_review', 'pending'],
      ['todo', 'succeeded', 'blocked', null, null, 'blocked', 'blocked', 'pending'],
      ['todo', 'paused', null, 'quota_exhausted', null, 'blocked', 'quota', 'pending'],
      ['todo', 'failed', null, null, 'device_lost', 'blocked', 'offline', 'pending'],
      ['todo', 'failed', null, null, null, 'failed', null, 'pending'],
      ['todo', 'preparing', null, null, null, 'running', null, 'running'],
      ['todo', 'running', null, null, null, 'running', null, 'running'],
      ['todo', 'finishing', null, null, null, 'running', null, 'running'],
      ['todo', 'queued', null, null, null, 'queued', null, 'running'],
      ['todo', 'succeeded', 'done', null, null, 'todo', null, 'todo'],
      ['done', 'running', null, null, null, 'done', null, 'done'],
      ['canceled', 'running', null, null, null, 'canceled', null, 'done'],
      ['duplicate', 'running', null, null, null, 'duplicate', null, 'done'],
    ]
    for (const [taskStatus, status, outcome, pauseReason, stopReason, state, reason, group] of scenarios) {
      await pool.query('update issues set status=$2 where id=$1', [id, taskStatus])
      await pool.query('update agent_runs set status=$2,outcome=$3,"pauseReason"=$4,"stopReason"=$5 where id=$1', [runId, status, outcome, pauseReason, stopReason])
      const detail = (await (await request(id)).json()).task
      const body = await (await listRequest(teamSelection)).json()
      const row = body.tasks.find((item: { id: string }) => item.id === id)
      for (const task of [detail, row]) assert.deepEqual([task.state, task.reason, task.blockedBy, task.group], [state, reason, null, group], `${taskStatus}/${status}/${outcome}`)
    }
    // Queued local devices use presence, while completed attempts ignore later device loss.
    const device = randomUUID()
    await pool.query(`insert into devices (id,"ownerId",name,kind,"lastSeenAt") values ($1,$2,'Test device','local',now()-interval '1 day')`, [device, owner])
    await pool.query(`update issues set status='todo' where id=$1`, [id])
    await pool.query(`update agent_runs set status='queued',outcome=null,"stopReason"=null,"deviceId"=$2 where id=$1`, [runId, device])
    const compare = async (state: string, reason: string | null) => {
      const task = (await (await request(id)).json()).task
      const row = (await (await listRequest(teamSelection)).json()).tasks.find((item: { id: string }) => item.id === id)
      for (const value of [task, row]) assert.deepEqual([value.state, value.reason], [state, reason])
    }
    await compare('blocked', 'offline')
    await pool.query('update devices set "lastSeenAt"=now(),"sessionOpenedAt"=now(),"sessionClosedAt"=NULL where id=$1', [device])
    await compare('queued', null)
    await pool.query('update devices set enabled=false where id=$1', [device])
    await compare('blocked', 'offline')
    await pool.query(`update agent_runs set status='succeeded',outcome='done' where id=$1`, [runId])
    await compare('todo', null)
    // Pending CLI approval is run-scoped and expires instead of remaining waiting forever.
    await pool.query(`update agent_runs set status='running',outcome=null where id=$1`, [runId])
    await pool.query(`insert into agent_tool_approvals (id,"runId","userId","deviceId","requestId",harness,method,input,digest,status,"expiresAt") values ($1,$2,$3,$4,'request','codex','fixture','{}','digest','pending',now()+interval '1 hour')`, [randomUUID(), runId, owner, device])
    await compare('waiting', 'approval')
    await pool.query(`update agent_tool_approvals set "expiresAt"=now()-interval '1 hour' where "runId"=$1`, [runId])
    await compare('running', null)

    await pool.query(`update issues set status='todo' where id=$1`, [id])
    await pool.query(`update agent_runs set status='succeeded',outcome='done',"stopReason"=null where id=$1`, [runId])
    await pool.query(`insert into run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status) values ($1,$2,$3,'https://github.com/acme/app','github.com/acme/app','awaiting_approval')`, [runId, owner, id])
    for (const task of [(await (await request(id)).json()).task, (await (await listRequest(teamSelection)).json()).tasks.find((item: { id: string }) => item.id === id)]) {
      assert.deepEqual([task.state, task.reason], ['waiting', 'approval'])
    }
  })
  await t.test('without a cookie or header, the Personal list and authorized task tenants keep their own decorations', async () => {
    const unselected = { workspaceId: null }
    const response = await listRequest(unselected)
    assert.equal(response.status, 200)
    const row = (await response.json()).tasks.find((item: { id: string }) => item.id === personalTask)
    assert.ok(row, 'the personal default is shared by the list and detail')
    const detail = await request(personalTask, unselected)
    assert.equal(detail.status, 200)
    const body = await detail.json()
    assert.equal(body.task.bot.id, personalBot)
    assert.equal(body.task.schedule.label, 'Every day at 10:00')
    assert.equal(body.live.workspaceId, own.id)
    assert.deepEqual(row.bot, body.task.bot)
    assert.deepEqual(row.schedule, body.task.schedule)

    const { loadWorkspaceContext } = await import('../lib/workspace-access')
    const defaultContext = await run('/api/workspace', () => loadWorkspaceContext(), unselected)
    assert.equal(defaultContext.workspace.id, own.id)
    const explicit = await run('/api/workspace', () => loadWorkspaceContext(teamWorkspace.id), unselected)
    assert.equal(explicit.workspace.id, teamWorkspace.id, 'an explicit business target still wins')
    const unselectedTeam = await request(issueId, unselected)
    assert.equal(unselectedTeam.status, 200, 'a native session reads the task in its persisted Workspace, independent of the Personal default')
    const teamBody = await unselectedTeam.json()
    assert.equal(teamBody.task.bot.id, bot)
    assert.equal(teamBody.live.workspaceId, teamWorkspace.id)
    const unselectedSchedule = await request(noRun, unselected)
    assert.equal(unselectedSchedule.status, 200)
    const scheduleBody = await unselectedSchedule.json()
    assert.equal(scheduleBody.task.schedule.label, 'Every day at 09:00')
    assert.equal(scheduleBody.live.workspaceId, teamWorkspace.id)
    const selectedTeam = await request(issueId, { workspaceId: teamWorkspace.id })
    assert.equal(selectedTeam.status, 200)
    assert.equal((await selectedTeam.json()).live.workspaceId, teamWorkspace.id)

    const savedTeam = { workspaceId: null, cookie: 'mikka-workspace=' + teamWorkspace.id }
    const savedContext = await run('/api/workspace', () => loadWorkspaceContext(), savedTeam)
    assert.equal(savedContext.workspace.id, teamWorkspace.id, 'a valid workspace cookie still wins')
    assert.equal((await request(issueId, savedTeam)).status, 200)
    const personalFromTeamCookie = await request(personalTask, savedTeam)
    assert.equal(personalFromTeamCookie.status, 200, 'a normal session cookie is a preference, not an authentication pin')
    const personalBody = await personalFromTeamCookie.json()
    assert.equal(personalBody.task.bot.id, personalBot)
    assert.equal(personalBody.live.workspaceId, own.id)
    const savedPersonal = { bearer: null, workspaceId: null, cookie: cookie + '; mikka-workspace=' + own.id }
    const teamFromPersonalCookie = await request(issueId, savedPersonal)
    assert.equal(teamFromPersonalCookie.status, 200)
    const cookieTeamBody = await teamFromPersonalCookie.json()
    assert.equal(cookieTeamBody.task.bot.id, bot)
    assert.equal(cookieTeamBody.live.workspaceId, teamWorkspace.id)
    const scheduleFromPersonalCookie = await request(noRun, savedPersonal)
    assert.equal(scheduleFromPersonalCookie.status, 200)
    assert.equal((await scheduleFromPersonalCookie.json()).task.schedule.label, 'Every day at 09:00')
    for (const workspaceId of ['not-a-workspace', randomUUID()]) {
      assert.equal((await request(personalTask, { workspaceId })).status, 404, 'an invalid or inaccessible header never falls back to Personal')
      assert.equal((await listRequest({ workspaceId })).status, 403)
    }
  })

  await t.test('task, run and Artifact origins are persisted, immutable and cannot disagree', async () => {
    const rows = (await pool.query(`select a.id,a."workspaceId" as artifact,r."workspaceId" as run,i."workspaceId" as task
      from artifacts a join agent_runs r on r.id=a."runId" join issues i on i.id=a."issueId"
      where a.id=any($1::uuid[]) order by a.id`, [artifactIds])).rows
    assert.equal(rows.length, 3)
    assert.ok(rows.every(row => row.artifact === row.run && row.run === row.task))
    const before = await persisted()
    await assert.rejects(pool.query('update issues set "workspaceId"=$2 where id=$1', [issueId, secondWorkspace.id]), error => sqlState(error) === '23514')
    await assert.rejects(seedRun(pool, { userId: owner, agentId: agent, workspaceId: secondWorkspace.id, botId: secondBot, issueId }), error => sqlState(error) === '23514')
    await assert.rejects(pool.query(`insert into artifacts(id,"userId","workspaceId",kind,title,"issueId","runId")
      values($1,$2,$3,'html','Rejected foreign origin',$4,$5)`, [randomUUID(), owner, secondWorkspace.id, issueId, latest]), error => sqlState(error) === '23514')
    assert.deepEqual(await persisted(), before)
  })

  await t.test('explicit workspace selections return 404 across tenants, and workspace tokens stay scoped', async () => {
    const personalPat = await createLegacyPersonalAccessToken(owner, own.id, { name: 'Mobile personal pin fixture', expiresAt: null })
    const ownerMember = (await workspace.query('select name,email,role from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2', [teamWorkspace.id, owner])).rows[0]
    assert.ok(ownerMember)
    try {
      assert.equal((await request(issueId, { workspaceId: own.id })).status, 404)
      assert.equal((await request(personalTask, teamSelection)).status, 404)
      assert.equal((await request(issueId, { bearer: personalPat.token })).status, 404)
      assert.equal((await request(personalTask, { bearer: personalPat.token, workspaceId: own.id })).status, 200)
      assert.equal((await request(issueId, { bearer: pat.token })).status, 200)
      await workspace.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])
      assert.equal((await request(issueId)).status, 404)
      assert.equal((await request(issueId, { bearer: pat.token })).status, 401, 'real PAT authentication refuses an inactive member')
      await workspace.query('delete from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2', [teamWorkspace.id, owner])
      assert.equal((await request(issueId)).status, 404)
      assert.equal((await request(issueId, { bearer: pat.token })).status, 401, 'a removed member cannot authenticate with a previously valid PAT')
    } finally {
      try {
        await workspace.query(`insert into mikka_workspace_members("workspaceId","userId",name,email,role,status)
          values($1,$2,$3,$4,$5,'active') on conflict("workspaceId","userId") do update set status='active'`,
        [teamWorkspace.id, owner, ownerMember.name, ownerMember.email, ownerMember.role])
      } finally { await revokePersonalAccessToken(owner, own.id, { id: personalPat.id }) }
    }
  })

  await t.test('the Personal default does not grant another user Personal task', async () => {
    const otherPersonal = await seedPersonalWorkspace(workspace, other)
    const unrelated = await seedIssue(pool, other, otherPersonal)
    assert.equal((await request(unrelated, { workspaceId: null })).status, 404)
    assert.equal((await request(unrelated, { workspaceId: own.id })).status, 404)
    assert.equal((await request(unrelated)).status, 404)
    assert.equal((await request(unrelated, { workspaceId: otherPersonal })).status, 404)
  })

  await t.test('one account switches Personal and two Shared tenants without mixing tasks, attempts or decorations', async () => {
    const examples = [
      { workspaceId: own.id, taskId: personalTask, runIds: [personalRun] },
      { workspaceId: teamWorkspace.id, taskId: issueId, runIds: [latest, first] },
      { workspaceId: secondWorkspace.id, taskId: secondTask, runIds: [secondRun] },
    ]
    for (const example of examples) {
      const selected = { workspaceId: example.workspaceId }
      const response = await listRequest(selected)
      assert.equal(response.status, 200)
      const body = await response.json()
      const expected = (await pool.query(`select id from issues where "userId"=$1 and "workspaceId"=$2 and "ownershipState"='bound' order by id`, [owner, example.workspaceId])).rows.map(row => row.id)
      assert.deepEqual(body.tasks.map((row: { id: string }) => row.id).sort(), expected)
      const detail = await request(example.taskId, selected)
      assert.equal(detail.status, 200)
      const value = await detail.json()
      assert.equal(value.task.id, example.taskId)
      assert.equal(value.live.workspaceId, example.workspaceId)
      assert.deepEqual(value.activity.filter((row: { kind: string }) => row.kind === 'attempt').map((row: { runId: string }) => row.runId), example.runIds)
      const browser = await request(example.taskId, { bearer: null, workspaceId: null, cookie: cookie + '; mikka-workspace=' + example.workspaceId })
      assert.equal(browser.status, 200, 'the native signed cookie reaches the same selected tenant')
      for (const foreign of examples.filter(row => row.workspaceId !== example.workspaceId)) {
        assert.equal((await request(foreign.taskId, selected)).status, 404)
        for (const id of [foreign.taskId, ...foreign.runIds]) assert.ok(!JSON.stringify(value).includes(id))
      }
    }
  })

  await t.test('a bound Shared task needs no Team link and remains visible with provider sync disabled', async () => {
    assert.equal((await workspace.query('select count(*)::int as n from mikka_team_issues where "issueId"=$1', [unlinkedTask])).rows[0].n, 0)
    assert.deepEqual((await pool.query('select "workspaceId","ownershipState","linearSyncPolicy" from issues where id=$1', [unlinkedTask])).rows[0],
      { workspaceId: teamWorkspace.id, ownershipState: 'bound', linearSyncPolicy: 'disabled' })
    const response = await request(unlinkedTask)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).task.id, unlinkedTask)
    assert.equal((await request(unlinkedTask, { bearer: peer.token })).status, 200, 'an active workspace peer can read without Team membership')
    const listed = await (await listRequest(teamSelection)).json()
    assert.ok(listed.tasks.some((row: { id: string }) => row.id === unlinkedTask))
  })

  await t.test('the single decoration query excludes unresolved tasks and foreign schedule origins', async () => {
    // Unresolved migration input is a legal quarantined row. Never turn off a
    // trigger or invent an impossible bound-task/foreign-run relationship.
    const pending = randomUUID(), foreignSchedule = randomUUID()
    await pool.query(`insert into issues(id,"userId","workspaceId","ownershipState",scope,title,content,status,priority)
      values($1,$2,null,'pending','workspace','Unresolved mobile fixture','{"type":"doc"}','todo','normal')`, [pending, owner])
    const definition = { title: 'Foreign schedule must not appear', timezone: 'UTC', timing: { kind: 'daily', time: '01:00', fold: 'earlier', gap: 'skip' },
      task: { kind: 'issue_snapshot', issueId: noRun }, misfire: 'skip', maxLatenessMinutes: 60 }
    await pool.query(`insert into user_schedules(id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status,next_at)
      values($1,$2,$3,$4,$5,$6,$7,$7,'active','2029-01-01T01:00:00Z')`, [foreignSchedule, owner, secondWorkspace.id, secondBot, randomUUID(), randomUUID(), definition])
    try {
      const selected = await measured(() => newestTaskRuns(owner, [noRun, secondTask, personalTask, pending], teamWorkspace.id))
      assert.equal(selected.statements, 1)
      assert.deepEqual(selected.value.map(row => row.issueId), [noRun])
      assert.equal(selected.value[0].runId, null)
      assert.equal(selected.value[0].schedule?.label, 'Daily task')
      const unscoped = await measured(() => newestTaskRuns(owner, [noRun, secondTask, pending]))
      assert.equal(unscoped.statements, 1, 'the authorized-ID batch remains one query when no explicit tenant argument is supplied')
      assert.deepEqual(unscoped.value.map(row => row.issueId).sort(), [noRun, secondTask].sort())
      assert.equal(unscoped.value.find(row => row.issueId === noRun)?.schedule?.label, 'Daily task')
      assert.equal(unscoped.value.find(row => row.issueId === secondTask)?.runId, secondRun)
      assert.equal(unscoped.value.find(row => row.issueId === secondTask)?.bot?.id, secondBot)
      assert.equal((await request(pending)).status, 404)
      const listBody = await (await listRequest(teamSelection)).json()
      assert.ok(!listBody.tasks.some((row: { id: string }) => row.id === pending))
      assert.equal(listBody.tasks.find((row: { id: string }) => row.id === noRun).schedule.label, 'Every day at 09:00')
      assert.equal((await (await request(noRun)).json()).task.schedule.label, 'Every day at 09:00')
    } finally {
      await pool.query('delete from user_schedules where id=$1', [foreignSchedule])
      await pool.query('delete from issues where id=$1', [pending])
    }
  })

  await t.test('real workspace PATs cannot borrow a browser cookie or override their pin with a selection header', async () => {
    const before = await persisted()
    const mixed = { bearer: pat.token, workspaceId: null, cookie: cookie + '; mikka-workspace=' + secondWorkspace.id }
    assert.equal((await request(issueId, mixed)).status, 200)
    const listed = await listRequest(mixed)
    assert.equal(listed.status, 200)
    const body = await listed.json()
    assert.ok(body.tasks.some((row: { id: string }) => row.id === issueId))
    assert.ok(!body.tasks.some((row: { id: string }) => row.id === personalTask || row.id === secondTask))
    assert.equal((await request(personalTask, mixed)).status, 404)
    assert.equal((await request(secondTask, mixed)).status, 404)
    for (const workspaceId of [own.id, secondWorkspace.id]) {
      assert.equal((await request(issueId, { ...mixed, workspaceId })).status, 404)
      const denied = await listRequest({ ...mixed, workspaceId })
      assert.equal(denied.status, 403)
      assert.deepEqual(await denied.json(), { error: 'workspaceAccessDenied' })
    }
    const malformed = { ...mixed, bearer: 'mkp_invalid' }
    assert.equal((await request(issueId, malformed)).status, 401)
    assert.equal((await listRequest(malformed)).status, 401)
    await revokePersonalAccessToken(owner, teamWorkspace.id, { id: pat.id })
    assert.equal((await request(issueId, mixed)).status, 401)
    assert.equal((await listRequest(mixed)).status, 401)
    assert.deepEqual(await persisted(), before)
  })

  await t.test('a native detail waiting for a membership lock rechecks a committed suspension before reading projections', async () => {
    const unselected = { workspaceId: null }
    assert.equal((await request(issueId, unselected)).status, 200)
    const blocker = await pool.connect()
    let reading: Promise<Response> | undefined
    let waiting: Promise<{ query: string }> | undefined
    try {
      const pid = Number((await blocker.query('select pg_backend_pid() as pid')).rows[0].pid)
      await blocker.query('BEGIN')
      await blocker.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])
      reading = request(issueId, unselected)
      const waitBlockedBy = async () => {
        for (let attempt = 0; attempt < 300; attempt++) {
          const { rows } = await pool.query<{ query: string }>(`select query from pg_stat_activity
            where datname=current_database() and state='active' and wait_event_type='Lock'
              and query ilike '%mikka_workspace_members%for share%' and $1::int=any(pg_blocking_pids(pid))`, [pid])
          if (rows.length) return rows[0]
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.fail('the real detail request must wait for the held membership update')
      }
      waiting = waitBlockedBy()
      const blocked = await Promise.race([
        waiting,
        reading.then(() => { throw new Error('Task detail escaped the held membership lock') }),
      ])
      assert.match(blocked.query, /mikka_workspace_members/)
      assert.match(blocked.query, /for share/i)
      await blocker.query('COMMIT')
      const denied = await reading
      assert.equal(denied.status, 404)
      assert.deepEqual(await denied.json(), { error: 'issueNotFound' })
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined)
      blocker.release()
      await Promise.allSettled([reading, waiting])
      await workspace.query(`update mikka_workspace_members set status='active' where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])
    }
    assert.equal((await request(issueId, unselected)).status, 200)
  })

  await t.test('suspension and removal deny the creator while another active member retains access', async () => {
    const before = await persisted()
    const unselected = { workspaceId: null }
    const ownerMember = (await workspace.query(`select name,email,role from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])).rows[0]
    assert.ok(ownerMember)
    try {
      assert.equal((await request(issueId, unselected)).status, 200)
      await workspace.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])
      assert.equal((await request(issueId, unselected)).status, 404)
      assert.equal((await request(unlinkedTask)).status, 404)
      assert.equal((await listRequest(teamSelection)).status, 403)
      assert.equal((await request(unlinkedTask, { bearer: peer.token })).status, 200)
      assert.equal((await request(secondTask, { workspaceId: secondWorkspace.id })).status, 200)
      await workspace.query(`update mikka_workspace_members set status='active' where "workspaceId"=$1 and "userId"=$2`, [teamWorkspace.id, owner])
      assert.equal((await request(issueId, unselected)).status, 200)
      await workspace.query('delete from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2', [teamWorkspace.id, owner])
      assert.equal((await request(issueId, unselected)).status, 404)
      assert.equal((await listRequest(teamSelection)).status, 403)
      assert.deepEqual(await persisted(), before)
    } finally {
      await workspace.query(`insert into mikka_workspace_members("workspaceId","userId",name,email,role,status)
        values($1,$2,$3,$4,$5,'active') on conflict("workspaceId","userId") do update set status='active'`,
      [teamWorkspace.id, owner, ownerMember.name, ownerMember.email, ownerMember.role])
    }
    assert.equal((await request(issueId, unselected)).status, 200)
  })

  await t.test('a native edit changes status, priority and assignee through the web rules and fences the revision', async () => {
    const task = await workspaceTask()
    const edit = (body: unknown, options: ReadOptions = {}) => run('/api/mobile/tasks/' + task, req => PATCH(req, { params: Promise.resolve({ id: task }) }), { ...teamSelection, ...options, method: 'PATCH', body })
    const read = async (options: ReadOptions = {}) => (await run('/api/mobile/tasks/' + task + '?options=1', req => GET(req, { params: Promise.resolve({ id: task }) }), { ...teamSelection, ...options })).json()
    const stored = async () => (await pool.query('select revision,status,priority,state_id,content from issues where id=$1', [task])).rows[0]
    try {
      const registryReads = () => [listProjects.mock.callCount(), listLabels.mock.callCount()]
      const before = registryReads()
      const opened = await read()
      assert.deepEqual(registryReads(), before, 'the native pickers do not read the Project or label registry')
      assert.deepEqual(Object.keys(opened.options).sort(), ['canEdit', 'members', 'priorities', 'states'])
      assert.equal(opened.options.canEdit, true)
      assert.deepEqual(opened.options.priorities, ['urgent', 'high', 'normal', 'low'])
      assert.deepEqual(opened.options.members.map((member: { id: string }) => member.id).sort(), [owner, other].sort())
      assert.ok(opened.options.states.length > 0 && opened.options.states.every((state: Record<string, unknown>) => !('taskCount' in state)))
      assert.deepEqual([opened.task.revision, opened.task.assignee, opened.task.status], [1, null, 'todo'])
      assert.deepEqual(Object.keys(await (await request(task)).json()).sort(), ['activity', 'live', 'task', 'timeline'], 'options only on request')

      const moved = await edit({ revision: 1, status: 'doing' })
      assert.equal(moved.status, 200)
      const movedBody = await moved.json()
      assert.deepEqual([movedBody.task.status, movedBody.task.revision], ['doing', 2])
      // The web's history row, attributed to the signed-in person, not to an agent.
      assert.deepEqual((await pool.query('select status,actor_type,actor_id from issue_versions where "issueId"=$1 and revision=2', [task])).rows, [{ status: 'doing', actor_type: 'user', actor_id: owner }])

      assert.deepEqual([(await edit({ revision: 1, priority: 'urgent' })).status, (await stored()).revision], [409, 2])
      assert.deepEqual(await (await edit({ revision: 1, priority: 'urgent' })).json(), { error: 'issueStale' })

      // One change per request: a combined body is refused before anything is saved.
      assert.deepEqual([(await edit({ revision: 2, priority: 'urgent', assigneeId: other })).status, (await stored()).revision, (await stored()).priority], [400, 2, 'normal'])
      assert.deepEqual([(await edit({ revision: 2, status: 'done', priority: 'urgent' })).status, (await stored()).revision, (await stored()).status], [400, 2, 'doing'])
      assert.equal((await (await edit({ revision: 2, priority: 'urgent' })).json()).task.priority, 'urgent')
      const both = await (await edit({ revision: 3, assigneeId: other })).json()
      assert.deepEqual([both.task.priority, both.task.assignee?.id, both.task.revision], ['urgent', other, 4])
      assert.deepEqual((await stored()).content.attrs.mikka.assignee, { kind: 'member', id: other, name: 'other', image: null })

      const review = opened.options.states.find((state: { category: string }) => state.category === 'review')
      const todo = opened.options.states.find((state: { category: string }) => state.category === 'todo')
      assert.ok(review && todo)
      const chosen = await (await edit({ revision: 4, status: 'review', stateId: review.id })).json()
      assert.deepEqual([chosen.task.status, chosen.task.stateId], ['review', review.id])
      assert.deepEqual([(await edit({ revision: 5, status: 'review', stateId: todo.id })).status, (await stored()).revision], [400, 5])

      const outsider = await edit({ revision: 5, assigneeId: randomUUID() })
      assert.deepEqual([outsider.status, await outsider.json()], [400, { error: 'memberNotJoined' }], 'only an active workspace member can be assigned')
      assert.equal((await stored()).revision, 5)
      assert.equal((await (await edit({ revision: 5, assigneeId: null })).json()).task.assignee, null)

      for (const body of [null, {}, { revision: 6 }, { revision: 6, stateId: review.id }, { revision: 6, priority: 'p0' }, { revision: 6, status: 'done', extra: true }])
        assert.deepEqual([(await edit(body)).status, (await stored()).revision], [400, 6], JSON.stringify(body))
      assert.equal((await edit({ revision: 6, status: 'done' }, { headers: { origin: 'https://attacker.example' } })).status, 403)
      assert.equal((await edit({ revision: 6, status: 'done' }, { bearer: null })).status, 401)
      assert.equal((await edit({ revision: 6, status: 'done' }, { bearer: peer.token, workspaceId: secondWorkspace.id })).status, 404)

      // A teammate with only a read grant reads the task but cannot edit or comment, as on the web.
      await pool.query(`update resource_access_policies set visibility='private' where kind='task' and id=$1`, [task])
      await pool.query(`insert into resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) values('task',$1,'account',$2,ARRAY['canReadContent'])`, [task, other])
      const reader = await read({ bearer: peer.token })
      assert.deepEqual([reader.task.revision, reader.options.canEdit], [6, false])
      assert.deepEqual(await (await edit({ revision: 6, status: 'done' }, { bearer: peer.token })).json(), { error: 'issueNotFound' })
      const readerComment = await run('/api/mobile/tasks/' + task + '/comments', req => comment(req, { params: Promise.resolve({ id: task }) }), { ...teamSelection, bearer: peer.token, method: 'POST', body: { body: 'Hi' } })
      assert.equal(readerComment.status, 404)
      assert.deepEqual([(await stored()).revision, (await stored()).status], [6, 'review'])
      assert.equal((await edit({ revision: 6, status: 'done' })).status, 200, 'the owner still edits a private task')
    } finally {
      await pool.query(`delete from resource_access_grants where "resourceKind"='task' and "resourceId"=$1`, [task])
      await pool.query('DELETE FROM issues WHERE id=$1', [task])
    }
  })

  await t.test('a native comment is a task discussion written as the signed-in account, once per client id', async () => {
    const task = await workspaceTask()
    await pool.query('update issues set content=$2 where id=$1', [task, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this description' }] }] }])
    const post = (body: unknown, options: ReadOptions = {}) => run('/api/mobile/tasks/' + task + '/comments', req => comment(req, { params: Promise.resolve({ id: task }) }), { ...teamSelection, ...options, method: 'POST', body })
    const discussions = (timeline: { kind: string; threadId?: string; body?: string }[]) => timeline.filter(row => row.kind === 'comment')
    try {
      const clientId = randomUUID()
      const created = await post({ body: '  Looks good from my phone  ', clientId })
      assert.equal(created.status, 201)
      const body = await created.json()
      assert.deepEqual([body.comment.kind, body.comment.body, body.comment.author, body.comment.authorId, body.comment.threadId], ['comment', 'Looks good from my phone', 'owner', owner, 'discussion-' + clientId])
      assert.equal(body.task.description, 'Keep this description')
      assert.equal(discussions(body.timeline).length, 1)

      const retried = await (await post({ body: 'Looks good from my phone', clientId })).json()
      assert.equal(discussions(retried.timeline).length, 1, 'a retried post lands once')
      assert.equal(retried.comment.messageId, body.comment.messageId)

      const teammate = await (await post({ body: 'Agreed' }, { bearer: peer.token })).json()
      assert.deepEqual([teammate.comment.author, teammate.comment.authorId], ['other', other])
      const detail = await (await request(task)).json()
      assert.deepEqual(discussions(detail.timeline).map(row => row.body), ['Looks good from my phone', 'Agreed'])
      assert.equal(detail.task.description, 'Keep this description')
      assert.equal((await pool.query('select count(*)::int as n from issue_documents where "issueId"=$1', [task])).rows[0].n, 1)

      assert.equal((await post({ body: 'Mine', clientId }, { bearer: peer.token })).status, 400, 'another account cannot reuse a client id')
      for (const invalid of [null, {}, { body: '   ' }, { body: 'x'.repeat(2001) }, { body: 'Hi', clientId: 'nope' }, { body: 'Hi', at: 'now' }])
        assert.equal((await post(invalid)).status, 400, JSON.stringify(invalid))
      assert.equal((await post({ body: 'Hi' }, { headers: { origin: 'https://attacker.example' } })).status, 403)
      assert.equal((await post({ body: 'Hi' }, { bearer: null })).status, 401)
      assert.equal((await post({ body: 'Hi' }, { bearer: peer.token, workspaceId: secondWorkspace.id })).status, 404)
      assert.equal(discussions((await (await request(task)).json()).timeline).length, 2)
    } finally {
      await pool.query('DELETE FROM issues WHERE id=$1', [task])
    }
  })

  await t.test('a first native comment on a task created with a mention keeps the editor description', async () => {
    const { actAs } = await import('../lib/acting-user')
    const { saveIssue } = await import('../app/actions/issues')
    const description = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ask ' },
      { type: 'mention', attrs: { id: other, label: 'other' } }, { type: 'text', text: ' to review' }] }] }
    const created = await scoped(() => actAs(owner, () => saveIssue({ workspaceId: teamWorkspace.id, title: 'Mention task', content: description, status: 'todo', priority: 'normal' })))
    assert.ok('issue' in created && created.issue, JSON.stringify(created))
    const task = created.issue.id
    try {
      assert.equal((await pool.query('select count(*)::int as n from issue_documents where "issueId"=$1', [task])).rows[0].n, 0, 'creation stores no collaboration document')
      const response = await run('/api/mobile/tasks/' + task + '/comments', req => comment(req, { params: Promise.resolve({ id: task }) }), { ...teamSelection, method: 'POST', body: { body: 'First from the phone' } })
      assert.equal(response.status, 201)
      const body = await response.json()
      assert.equal(body.comment.body, 'First from the phone')
      assert.match(body.task.description, /Ask .*other.* to review/)
      const saved = (await pool.query('select content from issues where id=$1', [task])).rows[0].content
      assert.deepEqual(saved.content[0].content.map((node: { type: string }) => node.type), ['text', 'mention', 'text'])
    } finally {
      await pool.query('DELETE FROM issues WHERE id=$1', [task])
    }
  })

  await t.test('a native comment survives another writer initializing the document first', async () => {
    const { actAs } = await import('../lib/acting-user')
    const { exchangeDocument } = await import('../app/actions/collaboration')
    const { mobileCommentExchange } = await import('../lib/mobile-task-edit')
    const { issueDocumentSeed } = await import('../lib/issue-document-seed')
    const { serverIssueSchema } = await import('../lib/issue-editor-schema-snapshot')
    const task = await workspaceTask()
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Raced description' }] }] }
    await pool.query('update issues set content=$2 where id=$1', [task, content])
    try {
      // The phone prepares its write against an uninitialized document...
      const phone = mobileCommentExchange({ id: task, content, initialized: false, threadId: 'discussion-raced', authorUserId: owner, body: 'Raced comment', at: new Date().toISOString() })
      assert.ok(phone?.seed)
      // ...then a web editor's first exchange initializes it with its own seed before the phone's exchange locks the task.
      const web = issueDocumentSeed(serverIssueSchema(), content, task)
      assert.ok(web)
      const { mobileTaskReader } = await import('../lib/mobile-tasks')
      const pinned = async (id: string) => (await mobileTaskReader({ id }, task))!.reader
      const [teammate, author] = [await pinned(other), await pinned(owner)]
      await scoped(() => actAs(teammate, () => exchangeDocument({ id: task, seed: Buffer.from(web).toString('base64') })))
      assert.equal((await pool.query('select count(*)::int as n from issue_documents where "issueId"=$1', [task])).rows[0].n, 1)
      await scoped(() => actAs(author, () => exchangeDocument(phone)))
      const detail = await (await request(task)).json()
      const raced = detail.timeline.filter((row: { kind: string; threadId?: string }) => row.kind === 'comment' && row.threadId === 'discussion-raced')
      assert.deepEqual(raced.map((row: { body: string; authorId: string }) => [row.body, row.authorId]), [['Raced comment', owner]])
      assert.equal(detail.task.description, 'Raced description')
    } finally {
      await pool.query('DELETE FROM issues WHERE id=$1', [task])
    }
  })

  await t.test('task detail projects canonical TaskPresentation on work=0 and work=1 while keeping side/subagent runs out of replyRunId', async () => {
    const { POST: readPresentations } = await import('../app/api/mobile/task-presentations/route')
    const zeroThreadTask = await workspaceTask()
    const workTask = await workspaceTask()
    await pool.query(`update issues set status='doing' where id=$1`, [workTask])
    const mainRun = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot, issueId: workTask, status: 'succeeded' })
    const sideRun = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot, issueId: workTask, status: 'running' })
    const subagentRun = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: teamWorkspace.id, botId: bot, issueId: workTask, status: 'running' })
    await pool.query(`update agent_runs set "createdAt"='2026-01-03T00:00:00Z',"threadRelation"=null where id=$1`, [mainRun])
    await pool.query(`update agent_runs set "createdAt"='2026-01-04T00:00:00Z',"threadRelation"='side' where id=$1`, [sideRun])
    await pool.query(`update agent_runs set "createdAt"='2026-01-05T00:00:00Z',"threadRelation"='subagent' where id=$1`, [subagentRun])
    const factoryId = randomUUID(), attemptId = randomUUID(), sourceId = randomUUID()
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      await tx.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
        VALUES($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Presentation parity fixture"}')`, [sourceId, owner, bot, workTask])
      await tx.query(`INSERT INTO factory_tasks(id,"userId","botId","issueId","sourceEventId","scopeVersion",route,stage,status,"attemptId",reason)
        SELECT $1,$2,$3,$4,$5,"scopeVersion",'{}','execute','passed',$6,'Presentation parity fixture' FROM issues WHERE id=$4`, [factoryId, owner, bot, workTask, sourceId, attemptId])
      await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
        VALUES($1,$2,'execute',1,1,'passed',$3,'Presentation parity fixture')`, [attemptId, factoryId, mainRun])
      await tx.query('COMMIT')
    } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
    try {
      const readDetail = (id: string, work: boolean) => run(
        `/api/mobile/tasks/${id}${work ? '?work=1' : ''}`,
        req => GET(req, { params: Promise.resolve({ id }) }),
        teamSelection,
      )
      const [listRes, batchRes] = await Promise.all([
        listRequest(teamSelection),
        run('/api/mobile/task-presentations', readPresentations, {
          ...teamSelection, method: 'POST', body: { workspaceId: teamWorkspace.id, issueIds: [zeroThreadTask, workTask] },
        }),
      ])
      assert.equal(listRes.status, 200)
      assert.equal(batchRes.status, 200)
      const listed = await listRes.json()
      const batch = await batchRes.json()
      const fields = ['primaryStatus', 'group', 'state', 'reason', 'blockedBy', 'factoryStage', 'runStatus', 'needsAction', 'blockedReason', 'completion'] as const

      for (const taskId of [zeroThreadTask, workTask]) {
        const [d0Res, d1Res] = await Promise.all([readDetail(taskId, false), readDetail(taskId, true)])
        assert.equal(d0Res.status, 200)
        assert.equal(d1Res.status, 200)
        const d0 = await d0Res.json()
        const d1 = await d1Res.json()
        const listRow = listed.tasks.find((item: { id: string }) => item.id === taskId)
        const batchItem = batch.items[taskId]
        assert.ok(listRow, `list must include ${taskId}`)
        assert.ok(batchItem, `batch must include ${taskId}`)
        assert.equal(d0.task.presentationVersion, 1)
        assert.equal(d1.task.presentationVersion, 1)
        assert.equal(d0.task.status, batchItem.primaryStatus)
        assert.equal(d1.task.status, batchItem.primaryStatus)
        for (const field of fields) {
          assert.equal(d0.task[field], batchItem[field], `work=0 ${field} matches canonical presentation`)
          assert.equal(d1.task[field], batchItem[field], `work=1 ${field} matches canonical presentation`)
          assert.equal(listRow[field], batchItem[field], `list ${field} matches canonical presentation`)
        }
      }

      const zeroDetail0 = await (await readDetail(zeroThreadTask, false)).json()
      assert.equal(zeroDetail0.task.primaryStatus, 'todo')
      assert.equal(zeroDetail0.task.factoryStage, null)
      assert.equal(zeroDetail0.task.runStatus, null)
      assert.equal(zeroDetail0.task.replyRunId, null)

      const workDetail0 = await (await readDetail(workTask, false)).json()
      const workDetail1 = await (await readDetail(workTask, true)).json()
      assert.equal(workDetail0.task.primaryStatus, 'doing', 'a finished run never closes business status')
      assert.equal(workDetail0.task.factoryStage, 'implement', 'work=0 includes Factory stage from canonical TaskPresentation')
      assert.equal(workDetail1.task.factoryStage, 'implement')
      assert.equal(workDetail0.task.replyRunId, mainRun, 'work=0 skips newer side/subagent runs when selecting replyRunId')
      assert.equal(workDetail1.task.replyRunId, mainRun, 'work=1 skips newer side/subagent runs when selecting replyRunId')
      const convIds = workDetail1.work.conversations.map((row: { id: string }) => row.id)
      assert.ok(convIds.includes(mainRun))
      assert.ok(!convIds.includes(sideRun) && !convIds.includes(subagentRun), 'work.conversations excludes side and subagent child runs')
    } finally {
      await pool.query('DELETE FROM factory_tasks WHERE id=$1 AND "userId"=$2', [factoryId, owner])
      await pool.query('DELETE FROM coordinator_events WHERE id=$1 AND "userId"=$2', [sourceId, owner])
      await pool.query('DELETE FROM agent_runs WHERE id=ANY($1::uuid[])', [[mainRun, sideRun, subagentRun]])
      await pool.query('DELETE FROM issues WHERE id=ANY($1::uuid[])', [[zeroThreadTask, workTask]])
    }
  })

  await t.test('invalid/missing IDs are 404; unauthenticated and expired native requests are 401', async () => {
    assert.equal((await request('invalid')).status, 404)
    assert.equal((await request(randomUUID())).status, 404)
    assert.equal((await request(issueId, { bearer: null })).status, 401)
    assert.equal((await listRequest({ bearer: null })).status, 401)
    await pool.query(`update session set "expiresAt"=now()-interval '1 minute' where id=$1`, [native.id])
    assert.equal((await request(issueId)).status, 401)
    assert.equal((await listRequest()).status, 401)
    assert.equal((await request(issueId, { bearer: null, cookie })).status, 401)
  })
})
