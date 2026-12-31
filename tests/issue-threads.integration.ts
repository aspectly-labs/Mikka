import { ownLiveRuntime } from './support/live-runtime'
import { seedWorkRun } from './support/workspace-admin-db'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { Pool } from 'pg'

// Explicitly refuse business databases. This executes the real server action and real SQL.
const target = new URL(process.env.E2E_DATABASE_URL ?? 'http://invalid')
if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || !target.pathname.endsWith('_e2e') || process.env.MIKKA_DATABASE_URL !== target.href || process.env.DATABASE_URL !== target.href) throw new Error('Thread integration requires the same isolated loopback *_e2e database for both stores')
const pool = new Pool({ connectionString: target.href, max: 1 })
const owner = randomUUID(), viewer = randomUUID(), outsider = randomUUID(), removed = randomUUID()
let issue = randomUUID()
const other = randomUUID(), workspace = randomUUID(), team = randomUUID(), agent = randomUUID()
const removedAgent = randomUUID()
// Supply the Next request boundary only; authentication still reads a real DB session.
let requestHeaders = new Headers()
let selectedWorkspace: string | undefined
mock.module('@/lib/server-runtime/headers', { namedExports: { cookies: async () => ({ get: (key: string) => key === 'mikka-workspace' && selectedWorkspace ? { value: selectedWorkspace } : undefined }), headers: async () => requestHeaders } })
mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en', getTranslations: async () => Object.assign((code: string) => code, { has: () => true }) } })
const bot = randomUUID()
test('real actions keep thread content with its owner; current members see only whose threads exist and their status', async t => {
  await ownLiveRuntime(t)
  const { pollIssueThreads, getIssueThread, replyToThread } = await import('../app/actions/agents')
  const { actAs } = await import('../lib/acting-user')
  const { requestRunStop } = await import('../lib/agent-runs')
  const { promoteIssueToTeam } = await import('../app/actions/issues')
  try {
    for (const id of [owner, viewer, outsider, removed]) await pool.query('INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1,$2,$3,false,now(),now())', [id, id === viewer ? 'Lin' : 'Isolated run test', `${id}@example.com`])
    const { auth } = await import('../lib/auth')
    const context = await auth.$context
    const sessionHeaders = async (userId: string) => {
      const session = await context.internalAdapter.createSession(userId)
      assert.ok(session)
      const signature = createHmac('sha256', context.secret).update(session.token).digest('base64')
      return new Headers({ cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}` })
    }
    const viewerHeaders = await sessionHeaders(viewer)
    const home = await seedFixtureWorkspace(pool, owner), removedHome = await seedFixtureWorkspace(pool, removed)
    selectedWorkspace = home
    for (const id of [issue, other]) await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority) VALUES ($1,$2,$4,$3,'{"type":"doc","content":[]}','todo','normal')`, [id, owner, 'Isolated thread', home])
    await pool.query('INSERT INTO issue_members ("issueId","userId","memberId") VALUES ($1,$2,$3),($1,$2,$4)', [issue, owner, viewer, removed])
    await pool.query('INSERT INTO agents (id,"userId",harness,name,instructions) VALUES ($1,$2,$3,$4,$5)', [agent,owner,'codex','Mikka Backend','PRIVATE INSTRUCTIONS'])
    const prompt = 'Route group replies'
    const ownerRun = { userId: owner, agentId: agent, prompt, promptTaskStart: 0, promptTaskLength: prompt.length, report: { summary: 'Routed' } }
    let run = await seedWorkRun(pool, { ...ownerRun, workspaceId: home, issueId: issue, status: 'running' })
    const otherRun = await seedWorkRun(pool, { ...ownerRun, workspaceId: home, issueId: other })
    await assert.rejects(seedWorkRun(pool, { ...ownerRun, workspaceId: removedHome, issueId: issue }), /thread_issue_workspace_mismatch/)
    await assert.rejects(pool.query('INSERT INTO agent_runs (id,"userId","issueId","agentId","workspaceId",status) VALUES ($1,$2,$3,$4,$5,\'succeeded\')', [randomUUID(),removed,issue,agent,removedHome]), /taskWorkspaceMismatch/, 'legacy membership cannot retarget a personal task into the caller workspace')
    await pool.query('INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,$4)', [bot, home, owner, 'Owned Bot'])
    await pool.query('INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)', [run, bot, home, owner])
    await pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)', [randomUUID(),run,JSON.stringify({type:'text-delta',id:'a',delta:'Reproduced it'})])
    await assert.rejects(actAs(outsider, () => pollIssueThreads(issue)))
    await assert.rejects(actAs(viewer, () => pollIssueThreads(other)))
    await assert.rejects(actAs(viewer, () => pollIssueThreads('invalid')))

    // A personal issue is the owner's alone (R-26): a legacy invitation grants nothing.
    await assert.rejects(actAs(viewer, () => pollIssueThreads(issue)))
    await assert.rejects(actAs(viewer, () => getIssueThread(issue, run)))
    const own = await actAs(owner, () => getIssueThread(issue, run))
    assert.ok(own.thread.threadId && own.thread.threadId !== run)
    selectedWorkspace = await seedFixtureWorkspace(pool, viewer)
    requestHeaders = viewerHeaders
    assert.equal((await replyToThread({ threadId: own.thread.threadId, text: 'Must not reach the agent' })).error, 'runNotFound')
    requestHeaders = new Headers()
    selectedWorkspace = home
    assert.deepEqual((await actAs(owner, () => getIssueThread(issue, run))).messages, [])
    assert.equal(own.thread.detail?.name, 'Route group replies')
    assert.equal(own.thread.detail?.agentName, 'Owned Bot', 'a computer thread displays its owning Bot, not the internal executor')
    await assert.rejects(actAs(owner, () => getIssueThread(other, run)))

    // A task never moves between tenants. First prove the browser promotion
    // refuses that transfer, then create a distinct task in the shared tenant.
    await pool.query('INSERT INTO mikka_workspaces (id,"userId",name) VALUES ($1,$2,$3)',[workspace,owner,'Isolated run workspace'])
    await pool.query('INSERT INTO mikka_teams (id,"workspaceId","userId",name,identifier) VALUES ($1,$2,$3,$4,$5)',[team,workspace,owner,'Run test','RUNTEST'])
    for (const id of [owner,viewer,removed]) await pool.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$3,$4,$5,$6)',[workspace,id,'Member',`${id}@example.com`,'member','active'])
    const ownerHeaders = await sessionHeaders(owner)
    requestHeaders = ownerHeaders
    const revision = (await pool.query('SELECT revision FROM issues WHERE id=$1', [issue])).rows[0].revision
    const denied = await promoteIssueToTeam({ requestId: randomUUID(), issueId: issue, revision, teamId: team, expectedTeamId: null })
    assert.ok('error' in denied)
    assert.equal(denied.error, 'teamIssueAccessDenied')
    assert.equal((await pool.query('SELECT "workspaceId" FROM issues WHERE id=$1', [issue])).rows[0].workspaceId, home)
    assert.equal((await pool.query('SELECT 1 FROM mikka_team_issues WHERE "issueId"=$1', [issue])).rowCount, 0)
    issue = randomUUID(); selectedWorkspace = workspace
    const sharedBot = randomUUID()
    await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,scope) VALUES ($1,$2,$3,'Isolated shared thread','{"type":"doc","content":[]}','todo','normal','workspace')`, [issue,owner,workspace])
    await pool.query('INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,$4)', [sharedBot,workspace,owner,'Owned Bot'])
    run = await seedWorkRun(pool, { ...ownerRun, workspaceId: workspace, issueId: issue, status: 'running' })
    await pool.query('INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)', [run,sharedBot,workspace,owner])
    await pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)', [randomUUID(),run,JSON.stringify({type:'text-delta',id:'a',delta:'Reproduced it'})])
    const promotion = await promoteIssueToTeam({ requestId: randomUUID(), issueId: issue, revision: 1, teamId: team, expectedTeamId: null })
    assert.ok('issue' in promotion && promotion.issue, JSON.stringify(promotion))
    assert.equal(promotion.issue.scope, 'workspace')
    assert.equal(promotion.issue.linearSyncBlocked, true)
    requestHeaders = new Headers()
    await pool.query('INSERT INTO agents (id,"userId",harness,name) VALUES ($1,$2,\'codex\',\'Owned collaborator executor\')', [removedAgent,removed])
    const collaborator = { userId: removed, agentId: removedAgent, prompt: 'Private collaborator work', report: { summary: 'Private result' } }
    const removedRun = await seedWorkRun(pool, { ...collaborator, workspaceId: workspace, issueId: issue })
    // A workspace issue: teammates see whose threads exist and their status, never their content.
    const { threads: listed } = await actAs(viewer, () => pollIssueThreads(issue))
    assert.deepEqual(listed.map(row => [row.detail, row.ownerName, row.ownedByCurrentUser]).sort(), [[null, 'Isolated run test', false], [null, 'Isolated run test', false]])
    assert.ok(!/Route|Mikka Backend|Owned Bot|Routed|PRIVATE/.test(JSON.stringify(listed)))
    await assert.rejects(actAs(viewer, () => getIssueThread(issue, run)))
    const { thread: { threadId } } = await actAs(owner, () => getIssueThread(issue, run))
    assert.ok(threadId)
    requestHeaders = viewerHeaders
    assert.equal((await replyToThread({ threadId, text: 'Check the fallback' })).error, 'runNotFound')
    requestHeaders = new Headers()
    // An acting-user override cannot attest a browser's human/session provenance.
    assert.equal((await actAs(owner, () => replyToThread({ threadId, text: 'No session' }))).error, 'authRequired')
    requestHeaders = ownerHeaders
    // The owner still reads and talks in their own thread through fresh cookie authentication.
    assert.deepEqual(await replyToThread({ threadId, text: 'Check the fallback' }), { sent: true, runId: run, continued: false })
    const after = await actAs(owner, () => getIssueThread(issue, run))
    assert.ok(after.thread.threadId && after.thread.threadId !== own.thread.threadId)
    assert.equal(after.chunks.length, 1)
    assert.deepEqual(after.messages.map(message => [message.text, message.mine]), [['Check the fallback', true]])
    assert.equal((await replyToThread({ threadId: own.thread.threadId, text: 'Wrong workspace' })).error, 'runNotFound')
    assert.equal((await replyToThread({ threadId, text: '   ' })).error, 'messageRequired')
    // Stopping stays with the owner.
    await assert.rejects(requestRunStop(viewer, run), /runNotFound/)
    const {rows:[unchanged]} = await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1',[run])
    assert.equal(unchanged.stopRequestedAt,null)
    await requestRunStop(owner, run)
    const {rows:[stopped]} = await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1',[run])
    assert.ok(stopped.stopRequestedAt instanceof Date)
    await requestRunStop(owner, run)
    const {rows:[repeated]} = await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1',[run])
    assert.equal(repeated.stopRequestedAt.getTime(),stopped.stopRequestedAt.getTime())
    // Suspension or removal from the workspace ends access, even with stale direct membership.
    await pool.query('UPDATE mikka_workspace_members SET status=$3 WHERE "workspaceId"=$1 AND "userId"=$2',[workspace,removed,'suspended'])
    assert.deepEqual((await actAs(viewer,()=>pollIssueThreads(issue))).threads.map(row=>row.id),[run])
    await assert.rejects(actAs(removed,()=>pollIssueThreads(issue)))
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2',[workspace,viewer])
    await assert.rejects(actAs(viewer,()=>pollIssueThreads(issue)))
    await assert.rejects(actAs(viewer,()=>getIssueThread(issue, run)))
    for (let i = 0; i < 21; i++) await seedWorkRun(pool, { userId: owner, workspaceId: workspace, issueId: issue, agentId: agent })
    const { threads: bounded } = await actAs(owner, () => pollIssueThreads(issue))
    assert.equal(bounded.length, 20)
    assert.ok(bounded.every(row => row.ownedByCurrentUser && row.id !== otherRun && row.id !== removedRun))
  } finally {
    console.error(`Retained thread fixture workspace=${workspace} issue=${issue} owner=${owner}`)
    await pool.end()
  }
})
