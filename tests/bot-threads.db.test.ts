import assert from 'node:assert/strict'
import test from 'node:test'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('Bot threads in the conversation directory', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { conversationDirectory } = await import('../lib/conversation-directory')
  const { inbox } = await import('../lib/inbox/runtime')
  const { botDefaultOptions } = await import('../lib/workspace-admin/bots')
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(async () => { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) })

  const owner = await seedUser(pool, 'owner'), member = await seedUser(pool, 'member'), outsider = await seedUser(pool, 'outsider')
  const ws = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const bot = await seedBoundBot(pool, ws.id, owner, { name: 'Reviewer' })
  const foreignBot = await seedBoundBot(pool, other.id, outsider)
  const agentId = await seedAgent(pool, owner)
  const issueId = await seedIssue(pool, owner, ws.id)
  await pool.query("update issues set title='Workspace task' where id=$1", [issueId])
  const task = await seedWorkRun(pool, { workspaceId: ws.id, userId: owner, agentId, botId: bot, issueId, status: 'running' })
  const chat = await seedWorkRun(pool, { workspaceId: ws.id, userId: owner, agentId, botId: bot })
  await pool.query(`update agent_runs set title='Private title',"titleSource"='manual',prompt='Private prompt',"lastReplyAt"=now()+interval '1 minute' where id=$1`, [chat])
  await seedWorkRun(pool, { workspaceId: other.id, userId: outsider, agentId: await seedAgent(pool, outsider), botId: foreignBot })
  const read = (user: string, botId = bot) => conversationDirectory(pool, user, ws.id, { botId })

  await t.test('the owner sees their latest reply first and a working task with its authorized title', async () => {
    const page = await read(owner)
    assert.deepEqual(page.items.map(row => row.id), [chat, task])
    assert.equal(page.items[0].title, 'Private title')
    assert.equal(page.items[1].issueId, issueId)
    assert.equal(page.items[1].taskTitle, 'Workspace task')
    assert.equal(page.items[1].state, 'working')
    assert.equal(page.cursor, null)
  })

  await t.test('a workspace member receives no other owner’s runs, title, prompt or cursor', async () => {
    assert.deepEqual(await read(member), { items: [], cursor: null })
    assert.deepEqual(await conversationDirectory(pool, member, ws.id, {}), { items: [], cursor: null })
  })

  await t.test('unreadable tasks disappear without exposing their identity', async () => {
    await pool.query(`update issues set content='{"type":"doc","attrs":{"mikka":{"deletedAt":"2026-01-01"}}}' where id=$1`, [issueId])
    assert.deepEqual((await read(owner)).items.map(row => row.id), [chat])
  })

  await t.test('keyset paging covers every tied run exactly once, confined to the selected Bot', async () => {
    const botId = await seedBoundBot(pool, ws.id, owner)
    assert.deepEqual(await read(owner, botId), { items: [], cursor: null })
    const { rows } = await pool.query<{ id: string }>(`
      with batch as (
        insert into threads(id,owner_id,workspace_id,bot_id,environment_id)
        select gen_random_uuid(),"ownerId","workspaceId",id,"environmentId" from bots cross join generate_series(1,101) where id=$1
        returning id,owner_id,workspace_id,bot_id
      )
      insert into agent_runs(id,"userId","workspaceId","botId","agentId",status,"createdAt","updatedAt",thread_id)
      select gen_random_uuid(),owner_id,workspace_id,bot_id,$2,'succeeded',now(),now(),id from batch returning id`,
      [botId, agentId])
    const first = await read(owner, botId)
    assert.equal(first.items.length, 100)
    assert.ok(first.cursor)
    const last = await conversationDirectory(pool, owner, ws.id, { botId, cursor: first.cursor })
    assert.equal(last.cursor, null)
    assert.deepEqual([...first.items, ...last.items].map(row => row.id), rows.map(row => row.id).sort().reverse())
  })

  await t.test('foreign Bots, outsiders and suspended members see no rows, malformed cursors are refused', async () => {
    assert.deepEqual(await read(owner, foreignBot), { items: [], cursor: null })
    assert.deepEqual(await read(outsider), { items: [], cursor: null })
    const memberBot = await seedBoundBot(pool, ws.id, member)
    const own = await seedWorkRun(pool, { workspaceId: ws.id, userId: member, agentId: await seedAgent(pool, member), botId: memberBot })
    assert.deepEqual((await read(member, memberBot)).items.map(row => row.id), [own])
    await pool.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [ws.id, member])
    assert.deepEqual(await read(member, memberBot), { items: [], cursor: null })
    await assert.rejects(conversationDirectory(pool, owner, ws.id, { botId: bot, cursor: { at: 'bad', pinned: false, id: chat } }), { name: 'ZodError' })
  })

  await t.test('canonical workStatus, attentionKind, and factoryStage project from run and factory_tasks state', async () => {
    const { randomUUID } = await import('node:crypto')
    const statusBot = await seedBoundBot(pool, ws.id, owner, { name: 'Status Bot' })
    const statusIssue = await seedIssue(pool, owner, ws.id)
    const statusRun = await seedWorkRun(pool, {
      workspaceId: ws.id, userId: owner, agentId, botId: statusBot, issueId: statusIssue, status: 'succeeded',
    })
    const visible = async () => (await read(owner, statusBot)).items.find(row => row.id === statusRun)
    await pool.query(`UPDATE agent_runs SET "createdAt"=now()-interval '90 days',"updatedAt"=now()-interval '90 days',
      "lastReplyAt"=NULL WHERE id=$1`, [statusRun])
    assert.equal(await visible(), undefined, 'an idle, unpinned Thread expires before the new review')
    const sourceEvent = randomUUID(), factoryTask = randomUUID(), attempt = randomUUID(), question = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,tier)
      VALUES($1,$2,$3,$4,'user_message',$5,'{}','background')`, [sourceEvent, owner, statusBot, statusIssue, `dir-status-${sourceEvent}`])
    await pool.query(`WITH task AS (
      INSERT INTO factory_tasks(id,"userId","workspaceId","botId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
      VALUES($1,$2,$3,$4,$5,$6,'{}','spec','passed',$7,'Spec ready') RETURNING id
    ) INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      SELECT $7,id,'spec',1,1,'passed',$8,'Spec ready' FROM task`,
      [factoryTask, owner, ws.id, statusBot, statusIssue, sourceEvent, attempt, statusRun])

    const readById = async (id: string) => (await conversationDirectory(pool, owner, ws.id, { botId: statusBot, archived: 'any' })).items.find(row => row.id === id)
    const readOne = () => readById(statusRun)
    assert.equal((await visible())?.attentionKind, 'spec_review')
    await pool.query('UPDATE factory_tasks SET "sourceEventId"=$2 WHERE id=$1', [factoryTask, randomUUID()])
    assert.equal(await visible(), undefined, 'an unauthorized review cannot revive an idle Thread')
    await pool.query('UPDATE factory_tasks SET "sourceEventId"=$2 WHERE id=$1', [factoryTask, sourceEvent])
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=now() WHERE id=$1', [statusRun])
    assert.equal(await visible(), undefined, 'manual archive wins over a review')
    assert.equal((await readOne())?.workStatus, 'archived')
    await pool.query('UPDATE agent_runs SET "conversationArchivedAt"=NULL WHERE id=$1', [statusRun])
    assert.deepEqual(
      { workStatus: (await readOne())?.workStatus, attentionKind: (await readOne())?.attentionKind, needsYouKind: (await readOne())?.needsYouKind, factoryStage: (await readOne())?.factoryStage },
      { workStatus: 'needs_you', attentionKind: 'spec_review', needsYouKind: 'spec_review', factoryStage: 'spec' },
    )

    // Fork and replaced threads on the same issue must never inherit its active factory_tasks
    const forkRun = await seedWorkRun(pool, {
      workspaceId: ws.id, userId: owner, agentId, botId: statusBot, issueId: statusIssue, status: 'succeeded', threadRelation: 'fork',
    })
    const replacedRun = await seedWorkRun(pool, {
      workspaceId: ws.id, userId: owner, agentId, botId: statusBot, issueId: statusIssue, status: 'succeeded', threadReplacedBy: statusRun,
    })
    for (const isolatedId of [forkRun, replacedRun]) {
      const item = await readById(isolatedId)
      assert.deepEqual(
        { workStatus: item?.workStatus, attentionKind: item?.attentionKind, needsYouKind: item?.needsYouKind, factoryStage: item?.factoryStage },
        { workStatus: 'done', attentionKind: null, needsYouKind: undefined, factoryStage: undefined },
      )
    }

    // Only a live question keeps this old Thread in the current directory.
    const threadId = (await readOne())?.threadId
    assert.ok(threadId)
    await pool.query(`UPDATE factory_tasks SET stage='execute',status='pending' WHERE id=$1`, [factoryTask])
    assert.equal(await visible(), undefined)
    const idleQuestion = randomUUID()
    await pool.query(`INSERT INTO factory_questions
      (id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision",
       "waitingBinding",kind,question,request,status,reason,"sourceEventId")
      SELECT $1,"userId","issueId",id,"attemptId",stage,$2,'synthetic',revision,'{}','decision','Which scope?','{}','open','test',"sourceEventId"
      FROM factory_tasks WHERE id=$3`, [idleQuestion, statusRun, factoryTask])
    assert.equal((await visible())?.attentionKind, 'question')
    await pool.query(`UPDATE factory_questions SET "expiresAt"=now()-interval '1 minute' WHERE id=$1`, [idleQuestion])
    assert.equal(await visible(), undefined)

    // An answered question waiting to resume has no outstanding human action.
    const thread = { workspaceId: ws.id, userId: owner, agentId, botId: statusBot, issueId: statusIssue, threadId }
    const origin = await seedWorkRun(pool, { ...thread, continuesRunId: statusRun, status: 'stopped', outcome: 'needs_input' })
    const asking = randomUUID()
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES($1,$2,'execute',1,2,'waiting',$3,'Asked a question')`, [asking, factoryTask, origin])
    await pool.query(`UPDATE factory_tasks SET stage='execute',status='pending',"attemptId"=$2 WHERE id=$1`, [factoryTask, asking])
    await pool.query(`INSERT INTO factory_questions(id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId","answerId","answerSource","answeredAt")
      VALUES($1,$2,$3,$4,$5,'execute',$6,'synthetic',1,'{}','context','Question','{}','answered','Answered',$7,$8,'human',now())`,
      [question, owner, statusIssue, factoryTask, asking, origin, sourceEvent, randomUUID()])
    const { createFactoryStore } = await import('../lib/factory/store')
    const { readFactoryFlow, readFactoryFlowStates } = await import('../lib/factory/public-flow')
    const { readWorkspaceBlueprints } = await import('../lib/factory/blueprint-http')
    const { listNeedsYou } = await import('../lib/needs-you')
    const store = createFactoryStore(pool, async (user, issue) => user === owner && issue === statusIssue, statusBot)
    const attention = async (turnId?: string) => {
      const row = await readOne()
      const pending = await inbox().list(owner, ws.id, 'pending', 50, undefined, statusBot)
      assert.equal((await inbox().pendingCounts(owner, ws.id, statusBot)).count, pending.items.length)
      const tx = await pool.connect()
      try {
        const task = await store.readTask(tx, owner, factoryTask)
        const flow = await readFactoryFlow(tx, task)
        const batch = (await readFactoryFlowStates(tx, [task])).get(task.id)
        assert.equal(flow.workStatus, row?.workStatus, 'Factory and Directory share the current primary turn')
        assert.equal(flow.needsYou?.kind, row?.needsYouKind)
        assert.equal(flow.needsYou?.runId, turnId)
        assert.equal(batch?.workStatus, flow.workStatus)
        assert.deepEqual(batch?.needsYou, flow.needsYou)
        if (turnId) {
          assert.equal(flow.needsYou?.since, (await pool.query('SELECT "updatedAt" FROM agent_runs WHERE id=$1', [turnId])).rows[0].updatedAt.toISOString())
          assert.equal(pending.items[0].runId, turnId)
        }
        const needs = (await listNeedsYou({ id: owner })).filter(item => item.issueId === statusIssue)
        const limit = pending.items[0]?.reason === 'quota'
        assert.deepEqual(needs.map(item => [item.threadId, item.kind, item.detail, item.createdAt]),
          flow.needsYou ? [[threadId, limit ? 'limit' : 'question', limit ? 'quota_exhausted' : flow.needsYou.kind, flow.needsYou.since]] : [])
        const graph = await readWorkspaceBlueprints(pool, { ownerId: owner, workspaceId: ws.id, botId: statusBot })
        assert.deepEqual(graph.recentRuns.map(item => [item.id, item.status, item.workStatus]), [[factoryTask, task.status, flow.workStatus]])
        assert.equal(graph.needsYouCount, Number(flow.workStatus === 'needs_you'))
        assert.equal(graph.stageCounts.implement.failed, Number(flow.workStatus === 'blocked'))
        assert.equal(graph.stageCounts.implement.waiting, Number(flow.workStatus === 'waiting' || flow.workStatus === 'needs_you'))
        assert.equal(graph.stageCounts.implement.active, Number(flow.workStatus === 'working'))
      } finally { tx.release() }
      return [row?.workStatus, row?.attentionKind, row?.needsYouKind, pending.items.map(item => item.reason)]
    }
    assert.deepEqual(await attention(), ['waiting', 'answered_question', undefined, []])
    await pool.query(`UPDATE agent_runs SET status='waiting_input',outcome=NULL WHERE id=$1`, [origin])
    assert.deepEqual(await attention(), ['waiting', 'answered_question', undefined, []])

    // The answer follows its own continuation. That continuation can still ask a different question or fail.
    await pool.query(`UPDATE agent_runs SET status='stopped',outcome='needs_input' WHERE id=$1`, [origin])
    const resumed = await seedWorkRun(pool, {
      ...thread, status: 'running',
      questionContinuation: { questionId: question, originRunId: origin, originSessionId: 'synthetic', followUp: 'Answer', followUpContext: [], requireSessionResume: true },
    })
    const next = randomUUID()
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES($1,$2,'execute',2,3,'running',$3,'Resuming')`, [next, factoryTask, resumed])
    await pool.query(`UPDATE factory_tasks SET status='running',"attemptId"=$2 WHERE id=$1`, [factoryTask, next])
    await pool.query(`UPDATE factory_questions SET status='resuming',"continuationRunId"=$2 WHERE id=$1`, [question, resumed])
    assert.deepEqual(await attention(), ['working', 'answered_question', undefined, []])
    await pool.query(`UPDATE agent_runs SET status='waiting_input' WHERE id=$1`, [resumed])
    assert.deepEqual(await attention(resumed), ['needs_you', 'question', 'question', ['needsReply']])
    await pool.query(`UPDATE agent_runs SET status='failed',outcome='failed' WHERE id=$1`, [resumed])
    assert.deepEqual(await attention(resumed), ['blocked', 'failed', 'failed', ['failed']])
    const followUp = await seedWorkRun(pool, { ...thread, continuesRunId: resumed, status: 'running' })
    // An unrelated primary Thread on the same Bot and issue must never supply this task's current turn.
    await seedWorkRun(pool, {
      workspaceId: ws.id, userId: owner, agentId, botId: statusBot, issueId: statusIssue, status: 'failed',
      createdAt: new Date(Date.now() + 1_000),
    })
    assert.deepEqual(await attention(), ['working', null, undefined, []], 'a later follow-up has no answer of its own')

    const deviceId = randomUUID()
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,"sessionOpenedAt","sessionClosedAt")
      VALUES($1,$2,'Workstation','local',true,now()-interval '1 hour',now())`, [deviceId, owner])
    await pool.query(`UPDATE agent_runs SET status='queued',"deviceId"=$2 WHERE id=$1`, [followUp, deviceId])
    assert.deepEqual(await attention(followUp), ['blocked', 'blocked', 'blocked', ['offline']])
    await pool.query(`UPDATE devices SET "sessionOpenedAt"=now() WHERE id=$1`, [deviceId])
    assert.deepEqual(await attention(), ['waiting', null, undefined, []], 'a reconnect clears the block before execution starts')
    await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [followUp])
    await pool.query(`UPDATE devices SET "sessionClosedAt"=now() WHERE id=$1`, [deviceId])
    assert.deepEqual(await attention(), ['working', null, undefined, []], 'only a queued turn waits for a local device')

    await pool.query(`UPDATE agent_runs SET status='waiting_input' WHERE id=$1`, [followUp])
    assert.deepEqual(await attention(followUp), ['needs_you', 'question', 'question', ['needsReply']])
    const pending = await inbox().list(owner, ws.id, 'pending', 50, undefined, statusBot)
    assert.deepEqual(pending.items.map(item => [item.factoryTaskId, item.threadId, item.runId]), [[factoryTask, threadId, followUp]])

    const { readFactoryActivity } = await import('../lib/factory/activity')
    const activity = await readFactoryActivity(pool, store, owner, factoryTask)
    assert.deepEqual(activity.timeline.waits.filter(wait => !wait.endedAt).map(wait => [wait.kind, wait.runId, wait.attemptId]),
      [['question', followUp, null]], 'a follow-up question is not a wait by the previous attempt')
    await pool.query(`UPDATE factory_questions SET "expiresAt"=NULL WHERE id=$1`, [idleQuestion])
    assert.deepEqual(await attention(), ['needs_you', 'question', 'question', ['needsReply']], 'an explicit question takes priority over a plain turn')
    await pool.query(`UPDATE factory_questions SET "expiresAt"=now()-interval '1 minute' WHERE id=$1`, [idleQuestion])

    await pool.query(`UPDATE agent_runs SET status='paused',"pauseReason"='quota_exhausted' WHERE id=$1`, [followUp])
    assert.deepEqual(await attention(followUp), ['blocked', 'blocked', 'blocked', ['quota']], 'a quota pause is a single action')

    const { captureRunFailure } = await import('@mikka/protocol/run-failure')
    const failureDetails = captureRunFailure({ statusCode: 401, code: 'invalid_api_key' }, { runId: followUp, credential: 'api_key' })
    await pool.query(`UPDATE agent_runs SET status='failed',outcome='failed',"pauseReason"=NULL,"failureDetails"=$2 WHERE id=$1`, [followUp, failureDetails])
    assert.deepEqual(await attention(followUp), ['blocked', 'blocked', 'blocked', ['api_key']])

    // Direct answer turn without a Factory task -> workStatus='done', attentionKind=null
    const directRun = await seedWorkRun(pool, {
      workspaceId: ws.id, userId: owner, agentId, botId: statusBot, status: 'succeeded',
    })
    await pool.query(`UPDATE agent_runs SET report='{"factoryOutcome":"answer"}'::jsonb WHERE id=$1`, [directRun])
    const directItem = (await conversationDirectory(pool, owner, ws.id, { botId: statusBot })).items.find(row => row.id === directRun)
    assert.equal(directItem?.workStatus, 'done')
    assert.equal(directItem?.attentionKind, null)
    assert.equal(directItem?.factoryStage, undefined)
  })

  await t.test('existing bot defaults remain compatible', async () => {
    const options = await botDefaultOptions(ws.id)
    assert.deepEqual(options.models, ['mikka', 'codex', 'claude'])
  })
})
