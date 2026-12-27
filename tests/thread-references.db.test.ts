import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import { personReferenceParts } from '../lib/thread-references'

test('stored reference markers distinguish threads and chats and keep unrelated text literal', () => {
  const id = randomUUID()
  const marker = `[[run:${id}]]`
  assert.deepEqual(personReferenceParts(`ref ${marker} ${id}`), [
    { kind: 'text', text: 'ref ' }, { kind: 'thread', id }, { kind: 'text', text: ' ' }, { kind: 'text', text: id },
  ])
  const chat = `[[chat:${id}]]`
  assert.deepEqual(personReferenceParts(`${chat} ${marker}`), [{ kind: 'chat', id }, { kind: 'text', text: ' ' }, { kind: 'thread', id }])
  assert.deepEqual(personReferenceParts('https://github.com/org/repo/pull/2'), [{ kind: 'pr', id: 'https://github.com/org/repo/pull/2' }])
  assert.equal(personReferenceParts('https://github.com.example/org/repo/pull/2')[0].kind, 'text')
})

async function mentionsFor(owner: string, workspaceId: string) {
  const { GET } = await import('../app/api/mentions/route')
  const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
  const { createLegacyPersonalAccessToken } = await import('../lib/tokens/store')
  const { token } = await createLegacyPersonalAccessToken(owner, workspaceId, { name: 'Local mention search' })
  return async (type: string, q: string, workspace = workspaceId, status = 200) => {
    const query = new URLSearchParams({ type, q, workspaceId: workspace })
    const request = new Request(`http://127.0.0.1:3000/api/mentions?${query}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const response = await runRequestScope(createRequestScope(request), () => GET(request, { params: Promise.resolve({}) }))
    assert.equal(response.status, status, type)
    const body = await response.json()
    if (status !== 200) return body.error
    assert.equal(body.type, type)
    return body.items.map((item: { id: string, title: string }) => [item.id, item.title])
  }
}

test('mention pages, durable references and run reads respect the viewer and workspace', { skip: !disposableDatabase(), timeout: 120_000 }, async () => {
  const { pool } = await import('../lib/db')
  const owner = 'mention-' + randomUUID(), other = 'mention-' + randomUUID()
  const chat = randomUUID(), issue = randomUUID(), agent = randomUUID(), run = randomUUID(), url = 'https://github.com/test/mikka/pull/2259'
  let workspace = '', foreign = ''
  try {
    for (const user of [owner, other]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [user, user + '@example.invalid'])
    workspace = await seedFixtureWorkspace(pool, owner)
    foreign = await seedFixtureWorkspace(pool, other)
    await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState")
      VALUES ($1,$2,'Checkout data',$3,'doing','normal',$4,'bound')`, [issue, owner, JSON.stringify({ type: 'doc', attrs: { mikka: { pullRequests: [{ url, title: 'Checkout fix', state: 'open' }] } } }), workspace])
    await pool.query(`INSERT INTO agents(id,"userId",name,harness) VALUES ($1,$2,'Coding','codex')`, [agent, owner])
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","issueId","agentId",status,prompt,"promptTaskStart","promptTaskLength",title,"titleSource")
      VALUES ($1,$2,$3,$4,$5,'running','Checkout',0,8,'Checkout','manual')`, [run, owner, workspace, issue, agent])
    await pool.query(`INSERT INTO conversations(id,"workspaceId",kind,title,"createdBy","creationPurpose") VALUES($1,$2,'group','Named citation',$3,'conversation')`, [chat,workspace,owner])
    await pool.query(`INSERT INTO conversation_members("conversationId","memberId","memberType",role) VALUES($1,$2,'user','owner')`, [chat,owner])
    const search = await mentionsFor(owner, workspace)
    const outsiderSearch = await mentionsFor(other, foreign)
    assert.deepEqual(await search('task', 'checkout'), [[issue, 'Checkout data']])
    assert.deepEqual(await search('pr', 'checkout'), [], 'issue metadata is not a published PR')
    await pool.query(`INSERT INTO run_publications("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest")
      VALUES($1,$2,$3,'https://github.com/test/mikka','github.com/test/mikka','published',$4)`,
    [run, owner, issue, JSON.stringify({ url, title: 'Checkout fix', state: 'open' })])
    assert.deepEqual(await search('pr', '2259'), [[url, 'Checkout fix']])
    assert.equal(await search('subagent', '', workspace, 400), 'searchInvalidParam')
    const { seedWorkRun } = await import('./support/workspace-admin-db')
    const { linkSubagentRun, readSubagentRuns } = await import('../lib/subagent-run-read')
    const child = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace })
    await linkSubagentRun(pool, owner, { parentRunId: run, childRunId: child, brief: 'Research' })
    const children = await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace, runId: run })
    assert.deepEqual(children?.map(item => item.id), [child])
    assert.equal(await readSubagentRuns(pool, { ownerId: other, workspaceId: foreign, runId: run }), null)
    const threadId = randomUUID()
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id,issue_id) VALUES ($1,$2,$3,$4)', [threadId, workspace, owner, issue])
    await pool.query('UPDATE agent_runs SET thread_id=$1 WHERE id=$2', [threadId, run])
    assert.deepEqual(await search('thread', 'checkout'), [[run, 'Checkout']])
    const { coordinatorBot } = await import('../lib/coordinator/coordinator-bot')
    const { getRun } = await import('../workflows/coordinator/steps')
    const host = await coordinatorBot(owner, workspace)
    const outsider = await coordinatorBot(other, foreign)
    for (const runId of [threadId, run]) {
      const detail = await getRun(owner, { runId }, undefined, host.botId)
      assert.ok('id' in detail)
      assert.equal(detail.id, run)
      assert.equal(detail.status, 'running')
      assert.deepEqual(await getRun(other, { runId }, undefined, outsider.botId), { error: 'runNotFound' })
    }
    const { handleGroup } = await import('../lib/group-conversations-store')
    const request = { resource: 'messages' as const, id: chat, origin: 'https://mikka.test', host: 'mikka.test' }
    const membership = async (workspaceId: string, userId: string) => Boolean((await pool.query(
      `SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status='active'`, [workspaceId, userId],
    )).rowCount)
    const body = `[[issue:${issue}]] [[run:${threadId}]] ${url}`
    const posted = await handleGroup(pool, membership, { ...request, userId: owner, method: 'POST',
      body: JSON.stringify({ body, mentions: [], expectedWorkspaceId: workspace, expectedOwnerId: owner }) })
    assert.equal(posted.status, 201)
    const read = await handleGroup(pool, membership, { ...request, userId: owner, method: 'GET' })
    assert.equal(read.status, 200)
    const first = (read.body as { messages: { body: string; mentions: unknown[] }[] }).messages[0]
    assert.equal(first.body, body)
    assert.deepEqual(first.mentions, [])
    assert.equal((await handleGroup(pool, membership, { ...request, userId: other, method: 'GET' })).status, 404)

    for (const type of ['task', 'thread', 'pr', 'bot', 'file']) {
      assert.deepEqual(await outsiderSearch(type, 'checkout'), [])
      assert.equal(await outsiderSearch(type, 'checkout', workspace, 403), 'searchAccessDenied')
    }
    await pool.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,deletedAt}',to_jsonb(now())) WHERE id=$1`, [issue])
    assert.deepEqual(await search('task', 'checkout'), [])

    // A newer bot still matches behind hundreds of older ones: the cap never applies before the name filter.
    const special = randomUUID()
    await pool.query(`INSERT INTO bots(id,"workspaceId","ownerId",name,"createdAt") SELECT gen_random_uuid(),$1,$2,'Filler '||n, now() - (n||' seconds')::interval FROM generate_series(1,600) n`, [workspace, owner])
    await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1,$2,$3,\'Special helper\')', [special, workspace, owner])
    assert.deepEqual(await search('bot', 'special'), [[special, 'Special helper']])
    const greek = randomUUID()
    await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1,$2,$3,\'ΟΣ\')', [greek, workspace, owner])
    assert.deepEqual(await search('bot', 'ΟΣ'), [[greek, 'ΟΣ']])
  } finally {
    await pool.query('DELETE FROM bots WHERE "workspaceId"=$1', [workspace])
    await pool.query('DELETE FROM conversations WHERE id=$1', [chat])
    await pool.query('DELETE FROM agent_runs WHERE id=$1 OR "parentRunId"=$1', [run])
    await pool.query('DELETE FROM threads WHERE workspace_id=$1 AND owner_id=$2', [workspace, owner])
    await pool.query('DELETE FROM issues WHERE id=$1', [issue])
    await pool.query('DELETE FROM agents WHERE id=$1', [agent])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "userId"=ANY($1)', [[owner, other]])
    await pool.query('DELETE FROM mikka_workspaces WHERE "userId"=ANY($1)', [[owner, other]])
    await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [[owner, other]])
  }
})

test('task mentions resolve codes case insensitively and exclude deleted and foreign tasks', { skip: !disposableDatabase(), timeout: 120_000 }, async () => {
  const { pool } = await import('../lib/db')
  const owner = 'mention-' + randomUUID(), other = 'mention-' + randomUUID()
  const task = randomUUID(), gone = randomUUID(), foreignTask = randomUUID()
  try {
    for (const user of [owner, other]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [user, user + '@example.invalid'])
    const workspace = await seedFixtureWorkspace(pool, owner)
    const foreign = await seedFixtureWorkspace(pool, other)
    const insert = (id: string, user: string, w: string, code: string, title: string, deleted = false) => pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState","issuedIdentifier")
      VALUES ($1,$2,$3,$4,'todo','normal',$5,'bound',$6)`, [id, user, title, JSON.stringify({ type: 'doc', attrs: { mikka: deleted ? { deletedAt: new Date().toISOString() } : {} } }), w, code])
    await insert(task, owner, workspace, 'CHAT-1', '校验聊天结构')
    await insert(gone, owner, workspace, 'CHAT-2', '已删除', true)
    await insert(foreignTask, other, foreign, 'CHAT-3', '别处的任务')
    const search = await mentionsFor(owner, workspace)
    for (const query of ['CHAT-1', 'chat-1', '校验']) {
      assert.deepEqual(await search('task', query), [[task, '校验聊天结构']], query)
    }
    for (const query of ['CHAT-2', 'CHAT-3', 'CHAT_']) assert.deepEqual(await search('task', query), [], query)
  } finally {
    await pool.query('DELETE FROM issues WHERE id=ANY($1)', [[task, gone, foreignTask]])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "userId"=ANY($1)', [[owner, other]])
    await pool.query('DELETE FROM mikka_workspaces WHERE "userId"=ANY($1)', [[owner, other]])
    await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [[owner, other]])
  }
})
