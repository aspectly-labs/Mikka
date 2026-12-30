// Real isolated PostgreSQL (#2939): a sub-agent is a child run of the run that dispatched it. The parent's owner reads
// each visible card within the same owner and Workspace.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedAgent, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('sub-agent child runs', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { readSubagentRuns, recordDispatchBrief } = await import('../lib/subagent-run-read')
  const { runLiveTargets } = await import('../lib/live/panels')
  t.after(() => pool.end())

  const owner = await seedUser(pool, 'crew-owner')
  const teammate = await seedUser(pool, 'crew-teammate')
  const stranger = await seedUser(pool, 'crew-stranger')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const claude = await seedAgent(pool, owner, 'claude_code')
  const codex = await seedAgent(pool, owner, 'codex')
  const teammateAgent = await seedAgent(pool, teammate)

  const parent = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: claude,
    issueId: await seedIssue(pool, owner, workspace.id), status: 'running' })
  const researcher = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: claude, status: 'running',
    parentRunId: parent, threadRelation: 'subagent', brief: '  找出购物车为空时\n结账崩溃的位置  ' })
  const coder = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: codex,
    issueId: await seedIssue(pool, owner, workspace.id), status: 'queued',
    parentRunId: parent, threadRelation: 'subagent', brief: '加空购物车的保护并补单测' })
  const profile = randomUUID()
  await pool.query(`INSERT INTO factory_agent_profiles (id,"ownerId","workspaceId",version,definition,digest,icon,color) VALUES ($1,$2,$3,1,$4,repeat('a',64),'lens','teal')`,
    [profile, owner, workspace.id, JSON.stringify({ name: 'Researcher', description: '', roles: [] })])
  await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2,"observedModel"='claude-opus-5-5',"createdAt"=now()+interval '1 second' WHERE id=$1`, [researcher,
    JSON.stringify({ model: 'claude-sonnet-5', agentProfile: { profileId: profile, name: 'Researcher', definition: { roles: ['research'], description: '' } } })])
  await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2,"createdAt"=now()+interval '2 seconds' WHERE id=$1`, [coder, JSON.stringify({ model: 'gpt-6-luna' })])

  await t.test('a parent dispatches two children; its owner reads both cards with every field', async () => {
    assert.equal(await recordDispatchBrief(pool, owner, coder, 'another line'), false)
    const children = await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: parent })
    assert.ok(children)
    assert.deepEqual(children.map(child => ({ id: child.id, status: child.status, subagent: child.subagent })), [
      { id: researcher, status: 'running', subagent: { profile: { name: 'Researcher', icon: 'lens', color: 'teal' }, model: 'claude-opus-5-5', brief: '找出购物车为空时 结账崩溃的位置' } },
      { id: coder, status: 'queued', subagent: { profile: null, model: 'gpt-6-luna', brief: '加空购物车的保护并补单测' } },
    ])
    assert.deepEqual(children.map(child => [child.latestRunId, child.harness]), [[researcher, 'claude_code'], [coder, 'codex']])
  })

  await t.test('a child shows the state of its own thread\'s newest run', async () => {
    const { rows: [{ thread_id: threadId }] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [researcher])
    const next = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: claude, status: 'waiting_input', threadId })
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [researcher])
    await pool.query(`UPDATE agent_runs SET "continuesRunId"=$2,"createdAt"=now()+interval '5 seconds' WHERE id=$1`, [next, researcher])
    const [first] = (await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: parent }))!
    assert.equal(first.id, researcher)
    assert.equal(first.latestRunId, next)
    assert.equal(first.finishedAt, null, 'a waiting continuation is not yet finished')
    const settledAt = new Date('2026-11-24T10:05:00.000Z')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=$2 WHERE id=$1`, [next, settledAt])
    const [settled] = (await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: parent }))!
    assert.equal(settled.finishedAt, settledAt.toISOString(), 'finishedAt reflects the latest run in the child chain')
    await pool.query(`UPDATE agent_runs SET status='waiting_input',"finishedAt"=NULL WHERE id=$1`, [next])
    assert.equal(first.status, 'waiting_input')
    assert.equal(first.subagent.brief, '找出购物车为空时 结账崩溃的位置', 'the brief belongs to the dispatch, not the continuation')
    const targets = await runLiveTargets(pool, pool, next, 'run')
    assert.ok(targets[0]?.events.some(event => event.kind === 'run' && event.id === parent), 'a continuation\'s change wakes the parent thread')
  })

  await t.test('a child\'s change wakes its parent\'s run key, for the owner only', async () => {
    const targets = await runLiveTargets(pool, pool, coder, 'run')
    assert.deepEqual(targets, [{ scope: { ownerId: owner, workspaceId: workspace.id }, events: [{ kind: 'run', id: coder }, { kind: 'run', id: parent }] }])
    const { rows: [{ thread_id: threadId }] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [coder])
    assert.deepEqual((await runLiveTargets(pool, pool, coder, 'thread'))[0].events, [{ kind: 'thread', id: coder }, { kind: 'thread', id: threadId }])
  })

  await t.test('a deep child thread wakes its dispatcher on another task exactly once', async () => {
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [coder])
    let latest = coder
    for (let i = 0; i < 65; i++) {
      const { rows } = await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId",thread_id,"issueId","continuesRunId",status,"createdAt")
        SELECT gen_random_uuid(),"userId","workspaceId","agentId",thread_id,"issueId",id,'succeeded',"createdAt"+interval '1 second' FROM agent_runs WHERE id=$1 RETURNING id`, [latest])
      latest = rows[0].id
    }
    const children = await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: parent })
    assert.equal(children?.find(child => child.id === coder)?.latestRunId, latest)
    const [target] = await runLiveTargets(pool, pool, latest, 'run')
    assert.deepEqual(target.events.filter(event => event.id === parent), [{ kind: 'run', id: parent }])
  })

  await t.test('a non-owner, another member, another Workspace and a foreign run read nothing', async () => {
    const foreign = await seedWorkRun(pool, { userId: teammate, workspaceId: workspace.id, agentId: teammateAgent })
    assert.equal(await readSubagentRuns(pool, { ownerId: stranger, workspaceId: workspace.id, runId: parent }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: teammate, workspaceId: workspace.id, runId: parent }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: owner, workspaceId: other.id, runId: parent }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: foreign }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: 'not-a-uuid' }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: owner, workspaceId: 'not-a-uuid', runId: parent }), null)
    assert.equal(await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: randomUUID() }), null)
    assert.deepEqual(await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: coder }), [], 'a child with no children of its own lists none')
  })

  await t.test('the parent ignores cross-owner, cross-Workspace and soft-deleted children', async () => {
    // Seed inconsistent links directly to exercise the reader independently of admission.
    await seedWorkRun(pool, { userId: teammate, workspaceId: workspace.id, agentId: teammateAgent,
      parentRunId: parent, threadRelation: 'subagent' })
    await seedWorkRun(pool, { userId: owner, workspaceId: other.id, agentId: claude, parentRunId: parent, threadRelation: 'subagent' })
    await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: claude,
      parentRunId: parent, threadRelation: 'subagent', deletedAt: new Date() })
    const children = await readSubagentRuns(pool, { ownerId: owner, workspaceId: workspace.id, runId: parent })
    assert.deepEqual(children?.map(child => child.id), [researcher, coder])
  })

  await t.test('a dispatch brief is written once, only on the owner\'s run', async () => {
    const loose = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: claude, status: 'queued' })
    assert.equal(await recordDispatchBrief(pool, owner, 'not-a-uuid', 'invalid'), false)
    assert.equal(await recordDispatchBrief(pool, teammate, loose, '不是我的'), false)
    assert.equal(await recordDispatchBrief(pool, owner, loose, '   '), false)
    assert.equal(await recordDispatchBrief(pool, owner, loose, '  更新 CHANGELOG\n和结账说明 '), true)
    assert.equal(await recordDispatchBrief(pool, owner, loose, '再写一次'), false)
    assert.deepEqual((await pool.query('SELECT brief, "parentRunId" FROM agent_runs WHERE id=$1', [loose])).rows[0],
      { brief: '更新 CHANGELOG 和结账说明', parentRunId: null })
  })

  await t.test('deleting the parent leaves its children as threads of their own', async () => {
    await pool.query('DELETE FROM agent_runs WHERE id=$1', [parent])
    assert.deepEqual((await pool.query('SELECT "parentRunId" FROM agent_runs WHERE id=ANY($1::uuid[])', [[researcher, coder]])).rows, [{ parentRunId: null }, { parentRunId: null }])
  })
})
