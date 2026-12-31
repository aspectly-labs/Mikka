import { createHmac, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { productionApplication } from '@mikka/desktop/test/production-application'
import { agentRuns } from '../../lib/db/schema'
import { admitWorkThread } from '../../lib/threads/store'
import { generatePersonalAccessToken } from '../../lib/tokens/format'

// Real compiled HTTP + Better Auth + PostgreSQL; all records are synthetic and retained.
const target = process.env.E2E_DATABASE_URL
if (!target || !['127.0.0.1', 'localhost'].includes(new URL(target).hostname) || new URL(target).pathname !== '/mikka_e2e') throw new Error('Site search requires isolated mikka_e2e')
const pool = new Pool({ connectionString: target, max: 2 })
const workspaceTarget = process.env.SITE_SEARCH_WORKSPACE_DATABASE_URL ?? target
const workspaceURL = new URL(workspaceTarget)
if (!['127.0.0.1', 'localhost'].includes(workspaceURL.hostname) || !['/mikka_e2e', '/mikka_workspace_e2e'].includes(workspaceURL.pathname)) throw new Error('Workspace fixtures require isolated loopback PG')
if (process.env.SITE_SEARCH_REQUIRE_DUAL_PG === '1' && (workspaceTarget === target || workspaceURL.port === new URL(target).port || workspaceURL.pathname !== '/mikka_workspace_e2e' || process.env.DATABASE_URL !== workspaceTarget)) throw new Error('Dedicated search CI must use distinct application/workspace PG services')
const workspacePool = new Pool({ connectionString: workspaceTarget, max: 2 })
let databaseIdentity: unknown
let applicationProcess: ChildProcess | undefined
const sockets = new Set<Socket>()
type Gate = { released?: boolean; captured: boolean; ids: string[]; frames: Buffer[]; socket?: Socket }
let gate: Gate | undefined
// Delay a real PG result after its SQL snapshot has already passed the ACL.
// Match its RowDescription (id/title/to_char), never auth responses. No SQL/data mocks.
const proxy = createServer(client => {
  sockets.add(client)
  const appURL = new URL(target!)
  const upstream = createConnection({ host: appURL.hostname, port: Number(appURL.port) })
  sockets.add(upstream)
  let buffered = Buffer.alloc(0)
  let held: Gate | undefined
  client.pipe(upstream)
  upstream.on('data', chunk => {
    buffered = Buffer.concat([buffered, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
    while (buffered.length >= 5) {
      const length = buffered.readInt32BE(1) + 1
      if (buffered.length < length) break
      const frame = buffered.subarray(0, length)
      buffered = buffered.subarray(length)
      const type = String.fromCharCode(frame[0])
      if (type === 'T' && gate && !gate.socket) {
        let offset = 7
        const fields: string[] = []
        for (let i = 0; i < frame.readInt16BE(5); i++) {
          const end = frame.indexOf(0, offset)
          fields.push(frame.toString('utf8', offset, end))
          offset = end + 19
        }
        if (fields.join(',') === 'id,title,to_char') { held = gate; held.socket = client }
      }
      if (held && !held.released) {
        held.frames.push(frame)
        if (type === 'D') held.ids.push(frame.toString('utf8', 11, 11 + frame.readInt32BE(7)))
        if (type === 'Z') { held.captured = true; held = undefined }
      } else { client.write(frame); if (type === 'Z') held = undefined }
    }
  })
  for (const socket of [client, upstream]) {
    socket.on('error', () => { client.destroy(); upstream.destroy() })
    socket.on('close', () => { sockets.delete(socket); if (socket === client) upstream.destroy(); else client.destroy() })
  }
})
function releaseGate() {
  if (!gate) return
  gate.released = true
  for (const frame of gate.frames) gate.socket?.write(frame)
  gate = undefined
}
async function startIsolatedApplication() {
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('PG proxy did not bind')
  const proxiedURL = new URL(target!)
  proxiedURL.port = String(address.port)
  const expectedRevision = (await execute('git', ['rev-parse', 'HEAD'])).stdout.trim()
  const application = await productionApplication(process.cwd(), { expectedRevision, hostname: '127.0.0.1', port: 3210 })
  applicationProcess = spawn(process.execPath, application.args, {
    env: { ...process.env, MIKKA_DATABASE_URL: proxiedURL.href, DATABASE_URL: workspaceTarget, BETTER_AUTH_URL: 'http://127.0.0.1:3210' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  // Keep logs bounded; they contain only synthetic runtime failures in this isolated process.
  let stderr = ''
  applicationProcess.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
  await expect.poll(async () => {
    if (applicationProcess?.exitCode !== null) throw new Error(`Search compiled ${application.kind} application exited: ${stderr}`)
    return fetch('http://127.0.0.1:3210/mikka/api/search?source=history').then(response => response.status).catch(() => 0)
  }, { timeout: 45000 }).toBe(401)
}
const owner = `site-search-${randomUUID()}`, outsider = `site-search-${randomUUID()}`
const workspace = randomUUID(), otherWorkspace = randomUUID(), secondWorkspace = randomUUID()
const sessionId = randomUUID(), foreignSessionId = randomUUID(), token = randomUUID()
const ownerTask = randomUUID(), secondOwnerTask = randomUUID(), ownedLinkedTask = randomUUID()
const scopedToken = generatePersonalAccessToken()
const secret = process.env.BETTER_AUTH_SECRET
if (!secret) throw new Error('Synthetic auth secret required')
const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac('sha256', secret).update(token).digest('base64')}`)}`
const prefix = `title-${randomUUID()}`
const archivedId = randomUUID(), emptyArchiveId = randomUUID(), foreignToken = randomUUID()
const foreignCookie = `better-auth.session_token=${encodeURIComponent(`${foreignToken}.${createHmac('sha256', secret).update(foreignToken).digest('base64')}`)}`
const boundary = { issue: randomUUID(), run: randomUUID(), agent: randomUUID(), history: randomUUID(), dm: randomUUID() }
const execute = promisify(execFile)
const archivedCompletion = 'root = TextContent("synthetic retained archive body")'
let groupIds: string[] = []
async function get(request: APIRequestContext, params: Record<string, string>, authenticated = true, authorization?: string) {
  const response = await request.get(`http://127.0.0.1:3210/mikka/api/search?${new URLSearchParams(params)}`, { headers: {
    cookie: authenticated ? cookie : '',
    ...(params.workspaceId ? { 'x-mikka-workspace-id': params.workspaceId } : {}),
    ...(authorization ? { authorization } : {}),
  } })
  expect(response.headers()['cache-control']).toBe('private, no-store')
  return { response, body: await response.json() }
}

test.beforeAll(async () => {
  const appIdentity = await pool.query('select current_database() name, pg_postmaster_start_time() started')
  const workspaceIdentity = await workspacePool.query('select current_database() name, pg_postmaster_start_time() started')
  databaseIdentity = { application: appIdentity.rows[0], workspace: workspaceIdentity.rows[0], distinctServices: new URL(target!).port !== workspaceURL.port }
  if (process.env.SITE_SEARCH_REQUIRE_DUAL_PG === '1') {
    expect(appIdentity.rows[0].name).toBe('mikka_e2e')
    expect(workspaceIdentity.rows[0].name).toBe('mikka_workspace_e2e')
  }
  console.log('search131 database identity:', JSON.stringify(databaseIdentity))
  await startIsolatedApplication()
  for (const id of [owner, outsider]) await pool.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values ($1,$1,$2,true,now(),now())', [id, `${id}@example.invalid`])
  await pool.query('insert into session (id,token,"userId","expiresAt","createdAt","updatedAt") values ($1,$2,$3,now()+interval \'1 hour\',now(),now())', [sessionId, token, owner])
  await pool.query('insert into session (id,token,"userId","expiresAt","createdAt","updatedAt") values ($1,$2,$3,now()+interval \'1 hour\',now(),now())', [foreignSessionId, foreignToken, outsider])
  for (const [id, user] of [[workspace, owner], [otherWorkspace, outsider], [secondWorkspace, owner]]) {
    await workspacePool.query('insert into mikka_workspaces (id,"userId",name,kind) values ($1,$2,\'Synthetic search\',\'team\')', [id, user])
    await workspacePool.query('insert into mikka_workspace_members ("workspaceId","userId",email,name,role,status) values ($1,$2,$3,$2,\'admin\',\'active\')', [id, user, `${user}@example.invalid`])
  }
  await pool.query('insert into personal_access_tokens (id,"userId","workspaceId",name,"tokenHash",hint,scopes) values ($1,$2,$3,\'Synthetic search\',$4,$5,ARRAY[\'legacy:full\']::text[])', [randomUUID(), owner, workspace, scopedToken.tokenHash, scopedToken.hint])
  await pool.query('insert into agent_sessions (id,"userId",title,"updatedAt") values ($1,$2,$3,\'1999-01-01T00:00:00Z\')', [archivedId, owner, `${prefix}-archive-locator`])
  await pool.query('insert into agent_turns (id,"sessionId","userId",prompt,completion,status,"attemptId") values ($1,$2,$3,\'synthetic archived question\',$4,\'complete\',$5)', [randomUUID(), archivedId, owner, archivedCompletion, randomUUID()])
  await pool.query('insert into agent_sessions (id,"userId",title,"updatedAt") values ($1,$2,$3,\'1998-01-01T00:00:00Z\')', [emptyArchiveId, owner, `${prefix}-empty-archive`])
  // A searchable task never grants its owner access to a colleague's private thread/history/DM.
  const boundaryTeam = randomUUID()
  await workspacePool.query('insert into mikka_workspace_members ("workspaceId","userId",email,name,role,status) values ($1,$2,$3,$2,\'member\',\'active\')', [workspace, outsider, `${outsider}@example.invalid`])
  await workspacePool.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,\'Search thread boundary\',\'STB\')', [boundaryTeam, workspace, owner])
  await pool.query('insert into issues (id,"userId","workspaceId",title,content,status,priority,scope) values ($1,$2,$3,$4,$5,\'todo\',\'normal\',\'workspace\')', [boundary.issue, owner, workspace, `${prefix}-thread-boundary`, JSON.stringify({ type: 'doc', attrs: { mikka: { number: 133 } } })])
  await workspacePool.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [boundary.issue, boundaryTeam, workspace, owner])
  await pool.query('insert into agents (id,"userId",harness,name,instructions) values ($1,$2,\'codex\',\'BOUNDARY_PRIVATE_AGENT\',\'BOUNDARY_PRIVATE_INSTRUCTIONS\')', [boundary.agent, outsider])
  const db = drizzle(pool)
  const threadId = await admitWorkThread(db, { workspaceId: workspace, ownerId: outsider, issueId: boundary.issue, botId: null, environmentId: null })
  const prompt = 'BOUNDARY_PRIVATE_PROMPT'
  const placed = await db.insert(agentRuns).values({
    id: boundary.run, userId: outsider, workspaceId: workspace, threadId, issueId: boundary.issue, agentId: boundary.agent,
    status: 'running', prompt, promptTaskStart: 0, promptTaskLength: prompt.length, report: { summary: 'BOUNDARY_PRIVATE_REPORT' },
  }).returning({ workspaceId: agentRuns.workspaceId, threadId: agentRuns.threadId })
  expect(placed).toEqual([{ workspaceId: workspace, threadId }])
  await pool.query('insert into run_chunks (id,"runId",seq,chunk) values ($1,$2,1,$3)', [randomUUID(), boundary.run, JSON.stringify({ type: 'text-delta', delta: 'BOUNDARY_PRIVATE_CHUNK' })])
  await pool.query('insert into agent_sessions (id,"userId",title) values ($1,$2,$3)', [boundary.history, outsider, `${prefix}-thread-boundary`])
  await pool.query('insert into agent_turns (id,"sessionId","userId",prompt,completion,status,"attemptId") values ($1,$2,$3,\'private archive question\',\'BOUNDARY_PRIVATE_ARCHIVE\',\'complete\',$4)', [randomUUID(), boundary.history, outsider, randomUUID()])
  await pool.query('insert into conversations (id,"workspaceId",kind,title,"createdBy") values ($1,$2,\'agent_dm\',$3,$4)', [boundary.dm, workspace, `${prefix}-thread-boundary`, outsider])
  await pool.query('insert into conversation_members ("conversationId","memberType","memberId",role) values ($1,\'user\',$2,\'member\')', [boundary.dm, owner])
  await pool.query('insert into conversation_messages (id,"conversationId",position,"authorType","authorId",body) values ($1,$2,1,\'user\',$3,\'BOUNDARY_PRIVATE_DM\')', [randomUUID(), boundary.dm, outsider])
  // Recent nonmatches and hidden matches cannot consume the page's visible LIMIT.
  for (const user of [owner, outsider]) await pool.query(`insert into agent_sessions (id,"userId",title,"updatedAt") select gen_random_uuid(),$1,$2||g,'2020-01-01T00:00:00.123456Z'::timestamptz + g * interval '1 microsecond' from generate_series(1,130) g`, [user, `${prefix}-history-`])
  await pool.query(`insert into agent_sessions (id,"userId",title,"updatedAt") select gen_random_uuid(),$1,'recent unrelated',now() from generate_series(1,130)`, [owner])
  await pool.query('insert into agent_sessions (id,"userId",title) values ($1,$2,$3)', [randomUUID(), owner, `${prefix} 50%_off`])
  const groups = await pool.query(`insert into conversations (id,"workspaceId",kind,title,"createdBy","createdAt") select gen_random_uuid(),$1,'group',$2||g,$3,'2020-01-01T00:00:00.123456Z'::timestamptz + g * interval '1 microsecond' from generate_series(1,125) g returning id`, [workspace, `${prefix}-group-`, owner])
  groupIds = groups.rows.map(row => row.id)
  await pool.query('insert into conversation_members ("conversationId","memberType","memberId",role) select unnest($1::uuid[]),\'user\',$2,\'member\'', [groupIds, owner])
  for (const [kind, w, member] of [['agent_dm', workspace, true], ['group', otherWorkspace, true], ['group', workspace, false]] as const) {
    const id = randomUUID()
    await pool.query('insert into conversations (id,"workspaceId",kind,title,"createdBy") values ($1,$2,$3,$4,$5)', [id, w, kind, `${prefix}-group-private`, outsider])
    if (member) await pool.query('insert into conversation_members ("conversationId","memberType","memberId",role) values ($1,\'user\',$2,\'member\')', [id, owner])
  }
  for (const suffix of ['page', 'peek']) {
    const rows = await pool.query(`insert into conversations (id,"workspaceId",kind,title,"createdBy") select gen_random_uuid(),$1,'group',$2,$3 from generate_series(1,2) returning id`, [workspace, `${prefix}-race-${suffix}`, owner])
    await pool.query('insert into conversation_members ("conversationId","memberType","memberId",role) select unnest($1::uuid[]),\'user\',$2,\'member\'', [rows.rows.map(row => row.id), owner])
  }
  const foreignTeam = randomUUID()
  // This creator had valid membership when the task was bound, then lost access.
  await workspacePool.query('insert into mikka_workspace_members ("workspaceId","userId",email,name,role,status) values ($1,$2,$3,$2,\'member\',\'active\')', [otherWorkspace, owner, `${owner}@example.invalid`])
  await workspacePool.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,\'Synthetic foreign team\',\'S131\')', [foreignTeam, otherWorkspace, outsider])
  await pool.query('insert into issues (id,"userId","workspaceId",title,content,status,priority,scope) values ($1,$2,$3,$4,$5,\'todo\',\'normal\',\'workspace\')', [ownedLinkedTask, owner, otherWorkspace, `${prefix}-owner-policy`, JSON.stringify({ type: 'doc', attrs: { mikka: { number: 132 } } })])
  await workspacePool.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [ownedLinkedTask, foreignTeam, otherWorkspace, owner])
  await workspacePool.query('update mikka_workspace_members set status=\'suspended\' where "workspaceId"=$1 and "userId"=$2', [otherWorkspace, owner])
  // Neither body nor prompt is a searchable source, even in an accessible container.
  await pool.query('insert into conversation_messages (id,"conversationId",position,"authorType","authorId",body) values ($1,$2,1,\'user\',$3,$4)', [randomUUID(), groupIds[0], owner, `${prefix}-body-secret`])
  const history = randomUUID()
  await pool.query('insert into agent_sessions (id,"userId",title) values ($1,$2,\'unrelated title\')', [history, owner])
  await pool.query('insert into agent_turns (id,"sessionId","userId",prompt,completion,status,"attemptId") values ($1,$2,$3,$4,$4,\'complete\',$5)', [randomUUID(), history, owner, `${prefix}-body-secret`, randomUUID()])
  // Provider scope is independent of the explicitly chosen tenant.
  for (const [id, user, workspaceId, number] of [[ownerTask, owner, workspace, 131], [randomUUID(), outsider, otherWorkspace, 131], [secondOwnerTask, owner, secondWorkspace, 134]] as const) {
    await pool.query('insert into issues (id,"userId","workspaceId",title,content,status,priority,scope) values ($1,$2,$3,$4,$5,\'todo\',\'normal\',\'personal\')', [id, user, workspaceId, `${prefix}-task`, JSON.stringify({ type: 'doc', attrs: { mikka: { number } } })])
  }
  const bound = await pool.query('select "workspaceId","ownershipState" from issues where id=$1', [boundary.issue])
  expect(bound.rows).toEqual([{ workspaceId: workspace, ownershipState: 'bound' }])
  if (process.env.SITE_SEARCH_REQUIRE_DUAL_PG === '1') {
    expect((await pool.query('select count(*)::int n from mikka_workspace_members where "userId"=$1', [owner])).rows[0].n).toBe(0)
    expect((await workspacePool.query('select count(*)::int n from agent_sessions where "userId"=$1', [owner])).rows[0].n).toBe(0)
    expect((await workspacePool.query('select count(*)::int n from issues where "userId"=$1', [owner])).rows[0].n).toBe(0)
    console.log('search131 placement: memberships only in workspace PG; task/history rows only in application PG')
  }
})
test.afterAll(async () => {
  try {
    const history = await pool.query('select id,"userId",title,"updatedAt" from agent_sessions where "userId"=any($1::text[])', [[owner, outsider]])
    const groups = await pool.query('select id,"workspaceId",kind,title,"createdBy","createdAt" from conversations where "createdBy"=any($1::text[])', [[owner, outsider]])
    const memberships = await pool.query('select "conversationId","memberType","memberId",role,"leftAt" from conversation_members where "memberId"=$1', [owner])
    const workspaces = await workspacePool.query('select "workspaceId","userId",status from mikka_workspace_members where "userId"=any($1::text[])', [[owner, outsider]])
    const tasks = await pool.query('select id,"userId","workspaceId","ownershipState",title,status,scope from issues where "userId"=any($1::text[])', [[owner, outsider]])
    const retainedSession = await pool.query('select id from session where id=$1', [sessionId])
    await mkdir('test-results', { recursive: true })
    // Retain only synthetic source rows and IDs; never export auth tokens/cookies.
    await writeFile('test-results/site-search-fixtures.json', JSON.stringify({ sha: process.env.GITHUB_SHA, databaseIdentity, boundary, owner, outsider, history: history.rows, groups: groups.rows, memberships: memberships.rows, workspaces: workspaces.rows, tasks: tasks.rows, retainedSession: retainedSession.rows }, null, 2))
  } finally {
    releaseGate()
    if (applicationProcess && applicationProcess.exitCode === null) {
      const exited = new Promise<void>(resolve => applicationProcess!.once('exit', () => resolve()))
      applicationProcess.kill('SIGTERM')
      await exited
    }
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => proxy.close(() => resolve()))
    await Promise.all([pool.end(), workspacePool.end()])
  }
})

test('owner titles and authorized group titles page beyond 100 with exact projections', async ({ request }) => {
  for (const [source, count, q] of [['history', 130, `${prefix}-history-`], ['groups', 125, `${prefix}-group-`]] as const) {
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const { response, body } = await get(request, { source, q, limit: '17', ...(source === 'groups' ? { workspaceId: workspace } : {}), ...(cursor ? { cursor } : {}) })
      expect(response.status()).toBe(200)
      expect(body.source).toBe(source)
      for (const row of body.items) {
        expect(seen.has(row.id)).toBe(false)
        seen.add(row.id)
        expect(Object.keys(row).sort()).toEqual((source === 'history' ? ['id', 'title', 'timestamp', 'type', 'scope'] : ['id', 'title', 'timestamp', 'type', 'workspaceId']).sort())
        expect(row.timestamp).toMatch(/\.\d{6}Z$/)
      }
      cursor = body.nextCursor
    } while (cursor)
    expect(seen.size).toBe(count)
  }
  const literal = await get(request, { source: 'history', q: '50%_off' })
  expect(literal.body.items).toHaveLength(1)
  for (const source of ['history', 'groups']) expect((await get(request, { source, q: `${prefix}-body-secret`, ...(source === 'groups' ? { workspaceId: workspace } : {}) })).body.items).toEqual([])
  const task = await get(request, { source: 'tasks', q: `${prefix}-task`, workspaceId: workspace })
  expect(task.response.status()).toBe(200)
  expect(task.body.items).toHaveLength(1)
  expect(task.body.items[0].type).toBe('task')
})

test('auth, unsupported sources, invalid input and workspace existence share private responses', async ({ request }) => {
  expect((await get(request, { source: 'history' }, false)).response.status()).toBe(401)
  for (const source of ['agents', 'knowledge']) expect((await get(request, { source })).response.status()).toBe(422)
  for (const params of [{ source: 'history', q: 'x'.repeat(201) }, { source: 'history', cursor: 'bad' }, { source: 'groups' }, { source: 'history', workspaceId: workspace }] as Record<string, string>[]) expect((await get(request, params)).response.status()).toBe(400)
  const foreign = await get(request, { source: 'groups', workspaceId: otherWorkspace })
  const missing = await get(request, { source: 'groups', workspaceId: randomUUID() })
  expect(foreign.response.status()).toBe(403)
  expect(missing.body).toEqual(foreign.body)
  const first = await get(request, { source: 'history', q: `${prefix}-history-`, limit: '1' })
  expect((await get(request, { source: 'history', q: 'different', cursor: first.body.nextCursor })).response.status()).toBe(400)
})

test('retired archive title hit locates owner history beyond the latest 100 without generation', async ({ request }) => {
  const found = await get(request, { source: 'history', q: `${prefix}-archive-locator` })
  expect(found.response.status()).toBe(200)
  expect(found.body.items).toHaveLength(1)
  expect(found.body.items[0]).toMatchObject({ id: archivedId, title: `${prefix}-archive-locator`, type: 'history', scope: 'owner' })
  const endpoint = `http://127.0.0.1:3210/mikka/api/agent/sessions?sessionId=${encodeURIComponent(found.body.items[0].id)}`
  const archive = await request.get(endpoint, { headers: { cookie } })
  expect(archive.status()).toBe(200)
  expect(archive.headers()['cache-control']).toBe('private, no-store')
  const saved = await archive.json()
  expect(saved.sessionId).toBe(archivedId)
  expect(saved.selectedSession).toEqual({ id: archivedId, title: `${prefix}-archive-locator` })
  expect(saved.turns[0].completion).toBe(archivedCompletion)
  expect(saved.sessions).toHaveLength(100)
  expect(saved.sessions.some((row: { id: string }) => row.id === archivedId)).toBe(false)
  const empty = await request.get(`http://127.0.0.1:3210/mikka/api/agent/sessions?sessionId=${emptyArchiveId}`, { headers: { cookie } })
  expect(empty.status()).toBe(200)
  const emptyBody = await empty.json()
  expect(emptyBody.selectedSession).toEqual({ id: emptyArchiveId, title: `${prefix}-empty-archive` })
  expect(emptyBody.turns).toEqual([])
  const fresh = await request.get('http://127.0.0.1:3210/mikka/api/agent/sessions?new=1', { headers: { cookie } })
  expect(fresh.status()).toBe(200)
  expect((await fresh.json()).selectedSession).toBeNull()
  // The selected title comes from the owner-scoped row, not the recent-list window.
  const foreign = await request.get(endpoint, { headers: { cookie: foreignCookie } })
  const missing = await request.get(`http://127.0.0.1:3210/mikka/api/agent/sessions?sessionId=${randomUUID()}`, { headers: { cookie: foreignCookie } })
  expect(foreign.status()).toBe(404)
  expect(missing.status()).toBe(404)
  const normalizeAntiEnum = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'requestId') {
        expect(v).toEqual(expect.stringMatching(/^req_/))
        out[k] = '<requestId>'
      } else {
        out[k] = normalizeAntiEnum(v)
      }
    }
    return out
  }
  expect(normalizeAntiEnum(await foreign.json())).toEqual(normalizeAntiEnum(await missing.json()))
  // Archive GET refreshes cookies; explicitly suppress the API context's cookie jar.
  expect((await request.get(endpoint, { headers: { cookie: '' } })).status()).toBe(401)
  const generated = await request.post('http://127.0.0.1:3210/mikka/api/agent', { headers: { cookie }, data: { prompt: 'synthetic retired generation must not execute' } })
  expect(generated.status()).toBe(404)
  const retained = await pool.query('select completion from agent_turns where "sessionId"=$1', [archivedId])
  expect(retained.rows.map(row => row.completion)).toEqual([archivedCompletion])
  console.log('search131 retired archive locator: title/id beyond recent100 -> owner GET 200, foreign/missing 404, unauthenticated 401, generation POST 404; selected title remains outside recent list')
})

test('searchable task grants no colleague thread content, old history or private DM authority', async ({ request }) => {
  const input = { q: `${prefix}-thread-boundary`, workspaceId: workspace }
  const task = await get(request, { ...input, source: 'tasks' })
  expect(task.response.status()).toBe(200)
  expect(task.body.items.map((row: { id: string }) => row.id)).toEqual([boundary.issue])
  expect(JSON.stringify(task.body)).not.toContain('BOUNDARY_PRIVATE_')
  for (const source of ['history', 'groups']) {
    const result = await get(request, { source, q: input.q, ...(source === 'groups' ? { workspaceId: workspace } : {}) })
    expect(result.response.status()).toBe(200)
    expect(result.body.items).toEqual([])
    expect(result.body.nextCursor).toBeNull()
  }
  const archive = `http://127.0.0.1:3210/mikka/api/agent/sessions?sessionId=${boundary.history}`
  const deniedArchive = await request.get(archive, { headers: { cookie } })
  expect(deniedArchive.status()).toBe(404)
  expect(await deniedArchive.text()).not.toContain('BOUNDARY_PRIVATE_')
  const ownedArchive = await request.get(archive, { headers: { cookie: foreignCookie } })
  expect(ownedArchive.status()).toBe(200)
  const foreignOwned = await ownedArchive.json()
  expect(foreignOwned.selectedSession).toEqual({ id: boundary.history, title: input.q })
  expect(foreignOwned.turns[0].completion).toBe('BOUNDARY_PRIVATE_ARCHIVE')
  const dm = await request.get(`http://127.0.0.1:3210/mikka/api/conversations/${boundary.dm}/messages`, { headers: { cookie } })
  expect(dm.status()).toBe(404)
  expect(await dm.text()).not.toContain('BOUNDARY_PRIVATE_')

  // Real server actions + separate PG stores via the existing internal actAs boundary.
  // This is not an HTTP action claim and does not replace auth/permission implementations.
  const script = `
    import assert from 'node:assert/strict'
    import { pollIssueThreads, getIssueThread, replyToThread } from './app/actions/agents.ts'
    import { createRequestScope, runRequestScope } from './apps/api/src/context.ts'
    import { actAs } from './lib/acting-user.ts'
    import { eq } from 'drizzle-orm'
    import { db, pool as applicationPool } from './lib/db/index.ts'
    import { runMessages } from './lib/db/schema.ts'
    import { workspaceDb } from './lib/workspace-db.ts'
    import { tokenWorkspace } from './lib/tokens/principal.ts'
    import { enterprisePrincipal } from './lib/enterprise/principal.ts'
    import { WORKSPACE_SELECTION_HEADER } from './lib/workspace-selection.ts'
    const { owner, outsider, boundary, workspace, sessionId, foreignSessionId, cookie } = JSON.parse(process.env.SEARCH_THREAD_FIXTURE)
    const ownerReader = { id: owner, [tokenWorkspace]: workspace, [enterprisePrincipal]: { kind: 'session', sessionId } }
    const outsiderReader = { id: outsider, [tokenWorkspace]: workspace, [enterprisePrincipal]: { kind: 'session', sessionId: foreignSessionId } }
    const inOwnerSession = async work => {
      const scope = createRequestScope(new Request('http://127.0.0.1:3210/mikka/api/rpc', {
        headers: { cookie, [WORKSPACE_SELECTION_HEADER]: workspace },
      }))
      try { return await runRequestScope(scope, work) }
      finally { await scope.after.finish() }
    }
    try {
      const { threads: rows } = await actAs(ownerReader, () => pollIssueThreads(boundary.issue))
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, boundary.run)
      assert.equal(rows[0].detail, null)
      assert.equal(rows[0].ownedByCurrentUser, false)
      assert.ok(rows[0].ownerName)
      assert.ok(!JSON.stringify(rows).includes('BOUNDARY_PRIVATE_'))
      const denied = error => error?.code === 'runNotFound'
      await assert.rejects(actAs(ownerReader, () => getIssueThread(boundary.issue, boundary.run)), denied)
      const own = await actAs(outsiderReader, () => getIssueThread(boundary.issue, boundary.run))
      assert.equal((await inOwnerSession(() => replyToThread({ threadId: own.thread.threadId, text: 'must not be written' }))).error, 'runNotFound')
      const messages = await db.select({ id: runMessages.id }).from(runMessages).where(eq(runMessages.runId, boundary.run)).limit(1)
      assert.deepEqual(messages, [])
      assert.equal(own.thread.prompt, 'BOUNDARY_PRIVATE_PROMPT')
      assert.ok(JSON.stringify(own.chunks).includes('BOUNDARY_PRIVATE_CHUNK'))
      console.log('search131 merged311 real actions: task owner sees metadata only; colleague read/send runNotFound; zero messages; thread owner reads real chunks')
    } finally { await Promise.all([applicationPool.end(), workspaceDb.$client.end()]) }
  `
  const result = await execute(process.execPath, ['--conditions=react-server', '--import', './tests/support/server-only-loader.mjs', '--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, BETTER_AUTH_URL: 'http://127.0.0.1:3210', SEARCH_THREAD_FIXTURE: JSON.stringify({ owner, outsider, boundary, workspace, sessionId, foreignSessionId, cookie }) }, timeout: 45000,
  })
  expect(result.stdout).toContain('zero messages; thread owner reads real chunks')
  console.log(result.stdout.trim())
  console.log('search131 merged311 Next HTTP: task hit 200, foreign history/group searches empty, foreign archive404/owner200, private DM404')
})

test('real query result rechecks group exit including the hidden lookahead before response', async ({ request }) => {
  for (const [suffix, index] of [['page', 0], ['peek', 1]] as const) {
    gate = { captured: false, ids: [], frames: [] }
    const currentGate = gate
    const params = { source: 'groups', workspaceId: workspace, q: `${prefix}-race-${suffix}`, limit: '1' }
    const pending = get(request, params)
    try {
      await expect.poll(() => currentGate.captured, { timeout: 10000 }).toBe(true)
      expect(currentGate.ids).toHaveLength(2) // SQL already returned an allowed page + lookahead.
      await pool.query('update conversation_members set "leftAt"=now() where "conversationId"=$1 and "memberId"=$2', [currentGate.ids[index], owner])
    } finally { releaseGate() }
    const denied = await pending
    expect(denied.response.status()).toBe(403)
    expect(denied.body).toEqual({ error: 'searchAccessDenied' })
    const retry = await get(request, params)
    expect(retry.response.status()).toBe(200)
    expect(retry.body.items).toHaveLength(1)
    expect(retry.body.nextCursor).toBeNull()
    console.log(`search131 ${suffix}-exit after real PG snapshot: 403, retry one authorized row, no nextCursor`)
  }
})

test('task source isolates the selected workspace and rechecks creator membership and PAT scope', async ({ request }) => {
  const snapshot = () => pool.query('select id,"workspaceId","ownershipState" from issues where "userId"=any($1::text[]) order by id', [[owner, outsider]])
  const before = (await snapshot()).rows
  for (const [workspaceId, id] of [[workspace, ownerTask], [secondWorkspace, secondOwnerTask]]) {
    const result = await get(request, { source: 'tasks', workspaceId, q: `${prefix}-task` })
    expect(result.response.status()).toBe(200)
    expect(result.body.items.map((row: { id: string }) => row.id)).toEqual([id])
  }
  const hidden = await get(request, { source: 'tasks', workspaceId: workspace, q: `${prefix}-owner-policy` })
  expect(hidden.response.status()).toBe(200)
  expect(hidden.body.items).toEqual([])
  expect(hidden.body.nextCursor).toBeNull()
  const revoked = await get(request, { source: 'tasks', workspaceId: otherWorkspace, q: `${prefix}-owner-policy` })
  expect(revoked.response.status()).toBe(403)
  expect(revoked.body).toEqual({ error: 'searchAccessDenied' })
  // The native PAT is bound to A even with a valid owner cookie and membership in B.
  const authorization = `Bearer ${scopedToken.token}`
  const scoped = await get(request, { source: 'tasks', workspaceId: workspace, q: `${prefix}-task` }, true, authorization)
  expect(scoped.response.status()).toBe(200)
  expect(scoped.body.items.map((row: { id: string }) => row.id)).toEqual([ownerTask])
  const outsideToken = await get(request, { source: 'tasks', workspaceId: secondWorkspace, q: `${prefix}-task` }, true, authorization)
  expect(outsideToken.response.status()).toBe(403)
  expect(outsideToken.body).toEqual({ error: 'searchAccessDenied' })
  expect((await snapshot()).rows).toEqual(before)
})

test('archived session preview reads a single deterministic latest turn while retaining owner-only access', async ({ request }) => {
  const archiveId = randomUUID()
  const [lowerId, higherId] = [randomUUID(), randomUUID()].sort()
  const timestamp = '2026-01-01T00:00:00Z'
  await pool.query('INSERT INTO agent_sessions(id,"userId",title,"updatedAt") VALUES($1,$2,$3,now())',
    [archiveId, owner, `${prefix}-one-preview`])
  for (const [id, prompt, completion] of [
    [lowerId, 'Earlier saved prompt', 'Earlier saved reply'],
    [higherId, 'Later saved prompt', 'Later saved reply'],
  ]) {
    await pool.query('INSERT INTO agent_turns(id,"sessionId","userId",prompt,completion,status,"attemptId","createdAt") VALUES($1,$2,$3,$4,$5,\'complete\',$6,$7)',
      [id, archiveId, owner, prompt, completion, randomUUID(), timestamp])
  }
  const url = 'http://127.0.0.1:3210/mikka/api/agent/sessions?new=1'
  const response = await request.get(url, { headers: { cookie } })
  expect(response.status()).toBe(200)
  const body = await response.json()
  expect(body.sessions.find((session: { id: string }) => session.id === archiveId)?.preview).toBe('Later saved reply')
  const outsiderResponse = await request.get(url, { headers: { cookie: foreignCookie } })
  expect(outsiderResponse.status()).toBe(200)
  const outsiderBody = await outsiderResponse.json()
  expect(outsiderBody.sessions.some((session: { id: string }) => session.id === archiveId)).toBe(false)
})

test('continuations recheck group leave, workspace suspension and real auth revocation', async ({ request }) => {
  const params = { source: 'groups', workspaceId: workspace, q: `${prefix}-group-`, limit: '1' }
  const first = await get(request, params)
  expect(first.body.nextCursor).toBeTruthy()
  await pool.query('update conversation_members set "leftAt"=now() where "conversationId"=any($1::uuid[]) and "memberId"=$2', [groupIds, owner])
  const left = await get(request, { ...params, cursor: first.body.nextCursor })
  expect(left.response.status()).toBe(200)
  expect(left.body.items).toEqual([])
  expect(left.body.nextCursor).toBeNull()
  await workspacePool.query('update mikka_workspace_members set status=\'suspended\' where "workspaceId"=$1 and "userId"=$2', [workspace, owner])
  expect((await get(request, { ...params, cursor: first.body.nextCursor })).response.status()).toBe(403)
  expect((await get(request, { source: 'tasks', workspaceId: workspace })).response.status()).toBe(403)
  // Owner archives remain personal even when a workspace membership is suspended.
  expect((await get(request, { source: 'history', q: `${prefix}-history-` })).body.items.length).toBeGreaterThan(0)
  // Pause the real title SELECT, revoke after initial auth, then allow it to finish.
  const locker = await pool.connect()
  let pending: ReturnType<typeof get> | undefined
  try {
    await locker.query('BEGIN')
    await locker.query('LOCK agent_sessions IN ACCESS EXCLUSIVE MODE')
    pending = get(request, { source: 'history', q: `${prefix}-history-` })
    await expect.poll(async () => {
      const result = await pool.query("select count(*)::int n from pg_stat_activity where wait_event_type='Lock' and state='active' and query like '%agent_sessions%' and pid<>pg_backend_pid()")
      return result.rows[0].n
    }, { timeout: 10000 }).toBeGreaterThan(0)
    await pool.query('update session set token=$1 where id=$2', [randomUUID(), sessionId])
  } finally {
    await locker.query('ROLLBACK')
    locker.release()
  }
  expect((await pending!).response.status()).toBe(401)
  expect((await get(request, { source: 'history' })).response.status()).toBe(401)
  expect((await pool.query('select id from session where id=$1', [sessionId])).rowCount).toBe(1)
})
