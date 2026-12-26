import assert from 'node:assert/strict'
import test from 'node:test'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('Bot threads in the conversation directory', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { conversationDirectory } = await import('../lib/conversation-directory')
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

  await t.test('existing bot defaults remain compatible', async () => {
    const options = await botDefaultOptions(ws.id)
    assert.deepEqual(options.models, ['mikka', 'codex', 'claude'])
  })
})
