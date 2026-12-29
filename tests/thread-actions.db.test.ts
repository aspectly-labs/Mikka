import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Connection, Pool } from 'pg'
import { ActionFailureError } from '../lib/action-error'
import { overrideDeploymentSwitch } from '../lib/deployment-switches'
import { decode, DESKTOP_RPC_PREVIOUS_VERSION, DESKTOP_RPC_VERSION } from '../lib/desktop-rpc/wire'
import { WORKSPACE_SELECTION_HEADER } from '../lib/workspace-selection'
import { inRequest, threadActionSession } from './support/thread-action-request'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedRun, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'

const origin = 'http://127.0.0.1:3199'
const refused = (error: string) => ({ error, params: undefined })

async function rpc(headers: Record<string, string>, name: string, args: unknown[], status = 200, version: number = DESKTOP_RPC_VERSION) {
  const desktop = !headers['x-mikka-rpc']
  const { POST } = desktop ? await import('../app/api/desktop/rpc/route') : await import('../apps/api/routes/browser-rpc')
  const request = new Request(origin + (desktop ? '/mikka/api/desktop/rpc' : '/mikka/api/rpc'), {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ action: 'agents.' + name, args, version }),
  })
  const response = await inRequest(request, () => POST(request))
  const body = await response.json()
  assert.equal(response.status, status, name + ' returned ' + (body.error?.code ?? response.status))
  assert.equal(body.version, version)
  assert.equal(body.ok, status === 200)
  return body.ok ? decode(body.result) : body.error.code
}

test('Thread actions use the signed-in owner and the current attempt', { skip: !dbUrl }, async t => {
  const env = { MIKKA_EDITION: 'community', BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomBytes(32).toString('hex') }
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  t.after(async () => {
    await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
    await pool.end()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const { auth } = await import('../lib/auth')
  const { internalAdapter } = await auth.$context
  const actions = await import('../app/actions/agents')
  const owner = await seedUser(pool, 'owner'), member = await seedUser(pool, 'teammate'), botId = randomUUID()
  await pool.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$2,$3,true,now(),now())',
    [botId, 'Bot-ID member', botId + '@example.invalid'])
  const { id: workspaceId } = await seedWorkspace(pool, owner, [
    { userId: owner, role: 'admin' }, { userId: member, role: 'member' }, { userId: botId, role: 'member' },
  ])
  await seedBoundBot(pool, workspaceId, owner, { id: botId, name: 'Owned Bot' })
  const agentId = await seedAgent(pool, owner)
  const session = await threadActionSession(owner, workspaceId)
  const browser = { ...session.headers, 'x-mikka-rpc': '1' }
  const desktop = async (userId: string) => {
    const stored = await internalAdapter.createSession(userId)
    assert.ok(stored)
    return { authorization: 'Bearer ' + stored.token, [WORKSPACE_SELECTION_HEADER]: workspaceId }
  }
  const native = await desktop(owner)
  const thread = async (status = 'running', agent = agentId) => {
    const issueId = await seedIssue(pool, owner, workspaceId)
    const input = { userId: owner, workspaceId, botId, agentId: agent, issueId }
    const runId = await seedWorkRun(pool, { ...input, status, prompt: 'Private thread', promptTaskStart: 0, promptTaskLength: 14 })
    const { rows: [{ thread_id: threadId }] } = await pool.query<{ thread_id: string }>('SELECT thread_id FROM agent_runs WHERE id=$1', [runId])
    const target = { issueId, runId }
    const detail = () => session.run(() => actions.getIssueThread(issueId, runId))
    const list = () => session.run(() => actions.pollIssueThreads(issueId))
    const send = (text: string, retryOriginalSession?: true) => session.run(() => actions.sendIssueThreadReply({ ...target, text, retryOriginalSession }))
    const messages = async () => (await pool.query(`SELECT m."runId",m."userId",m.text,m.origin
      FROM run_messages m JOIN agent_runs r ON r.id=m."runId" WHERE r."issueId"=$1 ORDER BY m."createdAt",m.id`, [issueId])).rows
    return { input, target, threadId, detail, list, send, messages }
  }

  await t.test('members see metadata only, including a member whose account ID equals the Bot ID', async () => {
    const { target, threadId, messages } = await thread()
    const { runId, issueId } = target
    const issued = [issueId, true, { version: 'a'.repeat(32), positions: [{ id: runId, version: 'b'.repeat(32) }] }]
    for (const userId of [member, botId]) {
      const actor = await desktop(userId)
      for (const version of [DESKTOP_RPC_VERSION, DESKTOP_RPC_PREVIOUS_VERSION]) {
        const call = (name: string, args: unknown[], status = 200) => rpc(actor, name, args, status, version)
        const list = await call('pollIssueThreads', [issueId]) as Awaited<ReturnType<typeof actions.pollIssueThreads>>
        assert.deepEqual(await call('pollIssueThreads', issued), list)
        const [row] = list.threads
        assert.deepEqual([row.id, row.status, row.ownerName, row.detail, row.question], [runId, 'running', 'owner', null, null])
        assert.doesNotMatch(JSON.stringify(row), /Private thread|Owned Bot/)
        assert.equal(await call('getIssueThread', [issueId, runId], 400), 'runNotFound')
        assert.deepEqual(await call('sendIssueThreadReply', [{ ...target, text: 'forged' }]), refused('runNotFound'))
        assert.deepEqual(await call('replyToThread', [{ threadId, text: 'forged' }]), refused('runNotFound'))
        for (const id of [runId, threadId]) assert.equal(await call('stopRun', [id], 400), 'runNotFound')
        assert.equal(await call('stopThread', [{ threadId, expectedLatestRunId: runId }], 400), 'runNotFound')
      }
    }
    const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const elsewhere = { ...native, [WORKSPACE_SELECTION_HEADER]: other.id }
    for (const args of [[issueId], issued])
      assert.equal(await rpc(elsewhere, 'pollIssueThreads', args, 400), 'issueNotFound')
    assert.equal(await rpc(elsewhere, 'getIssueThread', [issueId, runId], 400), 'issueNotFound')
    assert.equal(await rpc(elsewhere, 'stopRun', [threadId], 400), 'runNotFound')
    assert.deepEqual(await rpc(elsewhere, 'replyToThread', [{ threadId, text: 'wrong workspace' }]), refused('runNotFound'))
    assert.equal((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [runId])).rows[0].stopRequestedAt, null)
    assert.deepEqual(await messages(), [])
  })

  await t.test('the owner sees Bot, live revisions and attributed messages on both transports', async () => {
    const { target: { runId, issueId }, threadId, detail, messages } = await thread()
    await pool.query("INSERT INTO live_revisions(kind,id,revision) VALUES ('run',$1,7),('thread',$1,9)", [runId])
    const snapshot = await rpc(native, 'getIssueThread', [null, threadId]) as Awaited<ReturnType<typeof actions.getIssueThread>>
    assert.equal(snapshot.thread.detail?.agentName, 'Owned Bot')
    assert.deepEqual(snapshot.delivery, { modes: [], queued: [] })
    assert.partialDeepStrictEqual(snapshot.live?.revisions, { ['run:' + runId]: 7, ['thread:' + runId]: 9 })
    // Desktop 2513's first request on the wire, independent of the current encoder.
    const issued = [issueId, true, { version: { $mikka: 'undefined' }, positions: { $mikka: 'undefined' } }]
    for (const version of [DESKTOP_RPC_VERSION, DESKTOP_RPC_PREVIOUS_VERSION]) {
      const list = await rpc(native, 'pollIssueThreads', [issueId], 200, version) as Awaited<ReturnType<typeof actions.pollIssueThreads>>
      assert.deepEqual(await rpc(native, 'pollIssueThreads', issued, 200, version), list)
      assert.deepEqual(list, { threads: list.threads, live: { workspaceId }, work: null })
      assert.equal(list.threads[0].detail?.agentName, 'Owned Bot')
    }
    const sent = { sent: true, runId, continued: false }
    const stale = { threadId, requestId: randomUUID(), text: 'Obsolete reply', expectedLatestRunId: randomUUID() }
    assert.deepEqual(await rpc(browser, 'replyToThread', [stale]), refused('threadReplaced'))
    assert.deepEqual(await rpc(browser, 'sendIssueThreadReply', [{ issueId, runId, text: '  continue  ' }]), sent)
    const reply = { threadId, expectedLatestRunId: runId, expectedOwnerId: owner, expectedWorkspaceId: workspaceId, text: 'Retry', requestId: randomUUID() }
    for (const version of [DESKTOP_RPC_VERSION, DESKTOP_RPC_PREVIOUS_VERSION])
      for (const headers of [native, browser])
        assert.deepEqual(await rpc(headers, 'replyToThread', [reply], 200, version), sent)
    assert.deepEqual(await rpc(browser, 'replyToThread', [{ ...reply, expectedLatestRunId: randomUUID() }]), refused('threadReplaced'))
    assert.deepEqual(await messages(), ['continue', 'Retry'].map(text => ({ runId, userId: owner, origin: 'owner', text })))
    assert.deepEqual((await detail()).messages.map(m => [m.text, m.mine]), [['continue', true], ['Retry', true]])
  })

  await t.test('browser writes upgrade cached identity and reject API credentials and other sessions', async () => {
    const { target, messages } = await thread()
    const { actAs } = await import('../lib/acting-user')
    const signedIn = await threadActionSession(member, workspaceId)
    const stale = await session.signIn()
    const input = { ...target, text: 'Do not deliver' }
    const bare = { 'x-mikka-rpc': '1', [WORKSPACE_SELECTION_HEADER]: workspaceId }
    assert.equal(await rpc(bare, 'sendIssueThreadReply', [input], 401), 'desktop_session_expired')
    assert.equal(await rpc({ ...browser, ...native }, 'sendIssueThreadReply', [input], 403), 'desktop_rpc_request_invalid')
    for (const headers of [bare, signedIn.headers, { ...browser, ...native }]) {
      const send = () => actAs(owner, () => actions.sendIssueThreadReply(input))
      assert.deepEqual(await inRequest(new Request(origin, { headers }), send), refused('authRequired'))
    }
    await pool.query('DELETE FROM "session" WHERE id=$1', [stale.sessionId])
    const cached = { ...bare, ...stale.headers }
    const snapshot = await rpc(cached, 'getIssueThread', [target.issueId, target.runId]) as Awaited<ReturnType<typeof actions.getIssueThread>>
    assert.equal(snapshot.thread.id, target.runId)
    assert.deepEqual(await rpc(cached, 'sendIssueThreadReply', [input]), refused('authRequired'))
    assert.equal(await rpc(bare, 'stopRun', [target.runId], 401), 'desktop_session_expired')
    assert.deepEqual(await messages(), [])
  })

  await t.test('suspending the owner revokes the selected workspace and its Task', async () => {
    const { target, detail, send, messages } = await thread()
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const reader = { id: owner, [tokenWorkspace]: workspaceId }
    const membership = (status: string) => pool.query('UPDATE mikka_workspace_members SET status=$3 WHERE "workspaceId"=$1 AND "userId"=$2', [workspaceId, owner, status])
    assert.equal((await actAs(reader, detail)).thread.id, target.runId)
    await membership('suspended')
    try {
      for (const args of [[target.issueId], [target.issueId, true, {}]])
        assert.equal(await rpc(native, 'pollIssueThreads', args, 403), 'workspaceAccessDenied')
      assert.equal(await rpc(browser, 'getIssueThread', [target.issueId, target.runId], 403), 'workspaceAccessDenied')
      assert.equal(await rpc(browser, 'sendIssueThreadReply', [{ ...target, text: 'revoked' }], 403), 'workspaceAccessDenied')
      await assert.rejects(actAs(reader, detail), { code: 'issueNotFound' })
      assert.deepEqual(await actAs(reader, () => send('revoked')), refused('issueNotFound'))
      assert.deepEqual(await messages(), [])
    } finally { await membership('active') }
  })

  await t.test('Stop commits one timestamp and list invalidation, then reports the ended attempt', async () => {
    const { target: { runId }, threadId, detail, list, send, messages } = await thread()
    const state = async () => (await pool.query(`SELECT "stopRequestedAt",xmin::text AS version,
      (SELECT revision::int FROM live_revisions WHERE id=$2 AND kind='task_run_list') AS revision FROM agent_runs WHERE id=$1`,
    [runId, workspaceId])).rows[0]
    const before = await state()
    assert.equal(await rpc(native, 'stopThread', [{ threadId, expectedLatestRunId: randomUUID() }], 400), 'threadReplaced')
    assert.deepEqual(await state(), before)
    const ack = { stoppedRunIds: [runId] }
    assert.deepEqual(await rpc(native, 'stopRun', [runId]), ack)
    const stopped = await state()
    assert.ok(stopped.stopRequestedAt instanceof Date)
    assert.ok(stopped.revision > (before.revision ?? 0))
    assert.partialDeepStrictEqual((await detail()).thread, { stopping: true, stopRequestedAt: stopped.stopRequestedAt })
    assert.equal((await list()).threads[0].stopping, true)
    assert.deepEqual(await rpc(native, 'stopRun', [threadId], 200, DESKTOP_RPC_PREVIOUS_VERSION), ack)
    assert.deepEqual(await rpc(browser, 'stopThread', [{ threadId, expectedLatestRunId: runId }]), ack)
    assert.deepEqual(await state(), stopped)
    assert.deepEqual(await send('after stop'), refused('runNotFound'))
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [runId])
    assert.equal((await detail()).thread.stopping, false)
    assert.equal(await rpc(native, 'stopRun', [runId], 400), 'runChainEnded')
    await assert.rejects(session.run(() => actions.stopRun(runId)), error =>
      error instanceof ActionFailureError && error.code === 'runChainEnded' && error.params?.latestRunId === runId)
    assert.deepEqual(await messages(), [])
  })

  await t.test('send rechecks completion under the execution row lock', async () => {
    const { target: { runId }, send, messages } = await thread()
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      const { rows: [locked] } = await holder.query('SELECT pg_backend_pid() AS pid FROM agent_runs WHERE id=$1 FOR UPDATE', [runId])
      const pending = send('late')
      const deadline = Date.now() + 5000
      while (!(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [locked.pid])).rowCount) {
        assert.ok(Date.now() < deadline, 'send never waited on the locked run')
        await delay(10)
      }
      await holder.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [runId])
      await holder.query('COMMIT')
      assert.deepEqual(await pending, refused('runNotFound'))
      assert.deepEqual(await messages(), [])
    } finally { await holder.query('ROLLBACK'); holder.release() }
  })

  await t.test('validation refusals are distinct from unexpected PostgreSQL lock errors', async () => {
    const { target: { runId }, send, messages } = await thread()
    await assert.rejects(inRequest(new Request(origin), () => actions.stopRun(runId)), { code: 'authRequired' })
    await assert.rejects(session.run(() => actions.stopRun('invalid')), { code: 'runNotFound' })
    assert.deepEqual(await send('  '), refused('messageRequired'))
    const { createRequestDatabaseScope } = await import('../lib/db/request-scope')
    const url = new URL(dbUrl!)
    url.searchParams.set('options', '-c lock_timeout=150ms')
    const scope = createRequestDatabaseScope(url.href)
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM agent_runs WHERE id=$1 FOR UPDATE', [runId])
      await scope.run(async () => {
        const lockError = (error: unknown) => error instanceof Error && (error.cause as { code?: string })?.code === '55P03'
        await assert.rejects(session.run(() => actions.stopRun(runId)), lockError)
        await assert.rejects(send('retry'), lockError)
      })
      assert.deepEqual(await messages(), [])
      assert.equal((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [runId])).rows[0].stopRequestedAt, null)
    } finally { await holder.query('ROLLBACK'); holder.release(); await scope.close() }
  })

  const bindStage = async (issueId: string, runId: string | null, stage: string) => {
    const id = randomUUID(), attemptId = randomUUID(), sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload,"botId")
      VALUES ($1,$2,$3,'user_message',$4,'{"text":"Do the work"}',$5)`, [sourceEventId, owner, issueId, sourceEventId, botId])
    await pool.query(`WITH task AS (
        INSERT INTO factory_tasks(id,"userId","workspaceId","issueId","sourceEventId","attemptId",stage,status,route,reason,"botId")
        VALUES ($1,$2,$3,$4,$5,$6,$7,'running','{}','Thread control',$9) RETURNING id
      ) INSERT INTO factory_attempts(id,"taskId","runId",stage,ordinal,position,status,reason)
        SELECT $6,id,$8,$7,1,1,'running','Thread control' FROM task`, [id, owner, workspaceId, issueId, sourceEventId, attemptId, stage, runId, botId])
    return { id, attemptId, sourceEventId }
  }

  await t.test('only the owner sees the current question and authorized Factory task', async t => {
    const { detail, list, input, target: { runId, issueId }, send, messages } = await thread('stopped')
    // Observe the real driver so a redacted response cannot hide a private read.
    const parsed = t.mock.method(Connection.prototype, 'parse').mock
    const checkReads = async <T>(read: () => Promise<T>, questions: number, tasks?: number) => {
      parsed.resetCalls()
      const result = await read()
      const count = (table: string, field: string) => parsed.calls.filter(({ arguments: [query] }) =>
        query.text.includes(table) && query.text.includes(field)).length
      assert.equal(count('factory_questions', 'afterMs'), questions, 'question badge reads')
      if (tasks !== undefined) assert.equal(count('factory_tasks', 'sourceAllowed'), tasks, 'Factory task reads')
      return result
    }
    const badges = async () => [(await detail()).thread.question, (await list()).threads[0].question]
    const flags = ['factoryRouting', 'factoryLifecycle'] as const
    for (const flag of flags) overrideDeploymentSwitch(flag, true)
    try {
      assert.partialDeepStrictEqual((await detail()).thread, { issueId, factoryTaskId: null })
      const task = await bindStage(issueId, runId, 'review')
      await pool.query(`INSERT INTO factory_questions(id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId",
        "originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId")
        VALUES ($1,$2,$3,$4,$5,'review',$6,'original',1,'{}','decision','Private choice?','{}','waiting_user','Waiting',$7)`,
      [randomUUID(), owner, issueId, task.id, task.attemptId, runId, task.sourceEventId])
      // An independent verifier still has its question badge but cannot host the primary Thread's decisions.
      assert.partialDeepStrictEqual((await detail()).thread, { issueId, factoryTaskId: null, replyAvailable: false, retryAvailable: false })
      assert.deepEqual(await checkReads(badges, 2, 1), ['waiting', 'waiting'])
      assert.deepEqual(await send('Answer'), refused('threadCannotContinue'))
      const listed = await checkReads(async () =>
        rpc(await desktop(member), 'pollIssueThreads', [issueId]), 0, 0) as Awaited<ReturnType<typeof actions.pollIssueThreads>>
      assert.partialDeepStrictEqual(listed.threads[0], { id: runId, detail: null, question: null })
      assert.doesNotMatch(JSON.stringify(listed), /Private choice|Private thread|Owned Bot/)
      for (const flag of flags) {
        overrideDeploymentSwitch(flag, false)
        assert.deepEqual(await checkReads(badges, 0), [null, null], flag)
        overrideDeploymentSwitch(flag, true)
      }
      await pool.query('UPDATE factory_questions SET "userId"=$2 WHERE "originRunId"=$1', [runId, member])
      assert.deepEqual(await badges(), [null, null])
      await pool.query('UPDATE factory_questions SET "userId"=$2 WHERE "originRunId"=$1', [runId, owner])
      await pool.query('UPDATE factory_tasks SET "userId"=$2 WHERE id=$1', [task.id, member])
      assert.deepEqual(await badges(), [null, null])
      await pool.query('UPDATE factory_tasks SET "userId"=$2 WHERE id=$1', [task.id, owner])
      await pool.query("UPDATE factory_questions SET status='resuming' WHERE \"originRunId\"=$1", [runId])
      assert.deepEqual(await badges(), ['resuming', 'resuming'])
      await pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [runId])
      assert.deepEqual(await checkReads(badges, 0), [null, null])
      const work = await seedWorkRun(pool, { ...input, status: 'succeeded' })
      const primary = () => session.run(() => actions.getIssueThread(issueId, work))
      await pool.query('UPDATE factory_attempts SET position=2 WHERE id=$1', [task.attemptId])
      await pool.query(`INSERT INTO factory_attempts(id,"taskId","runId",stage,ordinal,position,status,reason)
        VALUES ($1,$2,$3,'execute',1,1,'passed','Primary work')`, [randomUUID(), task.id, work])
      assert.equal((await primary()).thread.factoryTaskId, task.id)
      const newer = await bindStage(issueId, null, 'execute')
      assert.equal((await primary()).thread.factoryTaskId, null, 'an unbound task cannot borrow another task’s primary thread')
      await pool.query('UPDATE factory_tasks SET "threadId"=(SELECT thread_id FROM agent_runs WHERE id=$2) WHERE id=$1', [newer.id, work])
      assert.equal((await primary()).thread.factoryTaskId, newer.id)
      assert.equal((await detail()).thread.factoryTaskId, null)
      await pool.query('UPDATE factory_tasks SET "botId"=NULL WHERE id=$1', [newer.id])
      await pool.query('UPDATE coordinator_events SET "botId"=NULL WHERE id=$1', [newer.sourceEventId])
      assert.equal((await primary()).thread.factoryTaskId, null, 'a matching event and task cannot bind a different Bot’s thread')
      await pool.query('UPDATE factory_tasks SET "botId"=$2 WHERE id=$1', [newer.id, botId])
      await pool.query('UPDATE coordinator_events SET "userId"=$2, "botId"=$3 WHERE id=$1', [newer.sourceEventId, member, botId])
      assert.partialDeepStrictEqual((await primary()).thread, { issueId, factoryTaskId: null })
      assert.equal(await checkReads(async () => rpc(await desktop(member), 'getIssueThread', [issueId, runId], 400), 0, 0), 'runNotFound')
      const pending = randomUUID()
      await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority)
        VALUES ($1,$2,'Unbound','{"type":"doc"}','todo','normal')`, [pending, owner])
      assert.equal(await checkReads(() => rpc(browser, 'getIssueThread', [pending, runId], 400), 0, 0), 'issueNotFound')
      assert.deepEqual(await messages(), [])
    } finally { for (const flag of flags) overrideDeploymentSwitch(flag, undefined) }
  })

  const readOnly = async ({ detail, send, messages, target }: Awaited<ReturnType<typeof thread>>) => {
    assert.partialDeepStrictEqual((await detail()).thread, { replyAvailable: false, retryAvailable: false })
    assert.deepEqual(await send('Steer'), refused('threadCannotContinue'))
    assert.deepEqual(await send('Retry', true), refused('threadCannotContinue'))
    assert.equal(await rpc(browser, 'btwIssueThreadMessage', [{ ...target, text: 'Side note' }], 400), 'threadCannotContinue')
    assert.equal(await rpc(native, 'compactThread', [target], 400), 'threadCannotContinue')
    assert.deepEqual(await messages(), [])
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [target.issueId])).rowCount, 1)
  }

  await t.test('missing control targets, active independent checks and subagents deny every human write', async () => {
    await readOnly(await thread('running', await seedAgent(pool, member)))
    const monitor = await thread()
    await bindStage(monitor.target.issueId, monitor.target.runId, 'monitor')
    assert.equal((await monitor.detail()).thread.factoryTaskId, null, 'independent checks do not own a primary handoff')
    await readOnly(monitor)
    const subagent = await thread()
    await pool.query(`UPDATE agent_runs SET "threadRelation"='subagent' WHERE id=$1`, [subagent.target.runId])
    assert.equal((await subagent.detail()).thread.threadRelation, 'subagent')
    await readOnly(subagent)
  })

  await t.test('failed runs without reports take human controls from the latest attempt stage', async () => {
    const { target, detail, threadId, input, send, messages } = await thread('failed')
    const controls = async (replyAvailable: boolean, retryAvailable: boolean) =>
      assert.partialDeepStrictEqual((await detail()).thread, { replyAvailable, retryAvailable })
    await controls(true, true)
    const task = await bindStage(target.issueId, target.runId, 'execute')
    await controls(true, true)
    const child = await seedRun(pool, { ...input, threadId, continuesRunId: target.runId, status: 'failed', error: 'Latest failure' })
    await pool.query(`INSERT INTO factory_attempts(id,"taskId","runId",stage,ordinal,position,status,reason)
      VALUES ($1,$2,$3,'review',2,2,'failed','Check')`, [randomUUID(), task.id, child])
    for (const stage of ['review', 'monitor']) {
      await pool.query('UPDATE factory_attempts SET stage=$2 WHERE "runId"=$1', [child, stage])
      await controls(false, false)
    }
    await pool.query("UPDATE factory_attempts SET stage='review' WHERE id=$1", [task.attemptId])
    await pool.query("UPDATE factory_attempts SET stage='execute' WHERE \"runId\"=$1", [child])
    await controls(true, true)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [child, { harness: 'claude_code', followUpControl: { kind: 'slash', name: 'goal' } }])
    await controls(true, false)
    assert.deepEqual(await send('Retry', true), refused('threadCannotContinue'))
    assert.deepEqual(await messages(), [])
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [target.issueId])).rowCount, 2)
  })

  await t.test('opening the root keeps its history but displays only the current failure', async () => {
    const { input, target: { runId }, detail, threadId } = await thread('stopped')
    const child = await seedRun(pool, { ...input, threadId, continuesRunId: runId, status: 'failed', error: 'Latest failure' })
    assert.partialDeepStrictEqual((await detail()).thread, {
      id: runId, rootRunId: runId, latestRunId: child, prompt: 'Private thread', status: 'failed',
      continuation: { id: child, status: 'failed' }, error: 'Latest failure',
    })
    await pool.query("UPDATE agent_runs SET status='failed',error='Historical failure' WHERE id=$1", [runId])
    for (const status of ['running', 'succeeded']) {
      await pool.query('UPDATE agent_runs SET status=$2,error=NULL WHERE id=$1', [child, status])
      assert.partialDeepStrictEqual((await detail()).thread, { id: runId, latestRunId: child, status, error: null })
    }
    await pool.query('UPDATE agent_runs SET status=$2,"stopRequestedAt"=now() WHERE id=$1', [child, 'running'])
    assert.partialDeepStrictEqual((await detail()).thread, { latestRunId: child, status: 'running', stopping: true })
    await pool.query('UPDATE agent_runs SET status=$2 WHERE id=$1', [child, 'cancelled'])
    const stopped = (await detail()).thread
    assert.partialDeepStrictEqual(stopped, { latestRunId: child, status: 'cancelled', stopping: false })
    assert.ok(stopped.stopRequestedAt instanceof Date)
  })
})
