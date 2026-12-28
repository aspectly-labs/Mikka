import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { createThread } from '../lib/threads/store'
import { dbUrl, seedAgent, seedBot, seedIssue, seedRun, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'

test('thread workspace read', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { readThreadMachineMetrics, readBotChatUploads } = await import('../lib/thread-workspace-read')
  t.after(() => pool.end())

  const owner = await seedUser(pool, 'workspace-owner')
  const teammate = await seedUser(pool, 'workspace-teammate')
  const outsider = await seedUser(pool, 'workspace-outsider')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const agent = await seedAgent(pool, owner, 'claude_code')
  const issue = await seedIssue(pool, owner, workspace.id)
  const { id: threadId } = await createThread(drizzle(pool), { ownerId: owner, workspaceId: workspace.id, issueId: issue })
  const work = { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: issue, threadId }
  const root = await seedRun(pool, work)
  const next = await seedRun(pool, { ...work, status: 'running' })
  await pool.query('UPDATE agent_runs SET "continuesRunId"=$2,"createdAt"=now()+interval \'1 second\' WHERE id=$1', [next, root])

  const cloud = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'cloud','cloud')`, [cloud, owner])
  await pool.query('UPDATE agent_runs SET "deviceId"=$2 WHERE id=$1', [next, cloud])
  const sandbox = `sb-${randomUUID()}`
  const machineStarted = new Date(Date.now() - 38 * 60_000)
  await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","sandboxId","snapshotId","operationId",state,"deviceId","createdAt")
    VALUES ($1,$2,$3,$4,'mikka-dev',$5,'running',$6,$7)`, [next, workspace.id, owner, sandbox, randomUUID(), cloud, machineStarted])

  const laptop = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name,platform) VALUES ($1,$2,'MacBook','darwin')`, [laptop, owner])
  const solo = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id })
  await pool.query('UPDATE agent_runs SET "deviceId"=$2 WHERE id=$1', [solo, laptop])

  const teammateAgent = await seedAgent(pool, teammate)
  const foreign = await seedWorkRun(pool, { userId: teammate, agentId: teammateAgent, workspaceId: workspace.id })

  await t.test('metrics come from the live sandbox\'s recorded samples, never for anyone else', async () => {
    const asked: string[] = []
    const samples = async (ownerId: string, sandboxId: string) => {
      asked.push(`${ownerId}:${sandboxId}`)
      return [
        { timestamp: new Date(Date.now() - 60_000), cpuCount: 4, cpuUsedPct: 10, memUsed: 1, memTotal: 8, diskUsed: 2, diskTotal: 40 },
        { timestamp: new Date(Date.now() - 10_000), cpuCount: 4, cpuUsedPct: 23, memUsed: 3, memTotal: 8, diskUsed: 11, diskTotal: 40 },
        { timestamp: 'garbage' },
      ]
    }
    const metrics = await readThreadMachineMetrics(pool, { ownerId: owner, workspaceId: workspace.id, runId: root }, samples)
    assert.equal(metrics?.cpuUsedPct, 23)
    assert.equal(metrics?.diskUsed, 11)
    assert.deepEqual(asked, [`${owner}:${sandbox}`])
    for (const [ownerId, workspaceId, runId] of [[teammate, workspace.id, root], [outsider, workspace.id, root], [owner, other.id, root], [owner, workspace.id, foreign]])
      assert.equal(await readThreadMachineMetrics(pool, { ownerId, workspaceId, runId }, samples), null)
    assert.equal(await readThreadMachineMetrics(pool, { ownerId: owner, workspaceId: workspace.id, runId: solo }, samples), null, 'a computer has no sandbox metrics')
    assert.equal(asked.length, 1, 'a denied or local read never asks the provider')
  })

  await t.test('a Bot chat\'s uploads are the reader\'s own, in the Bot\'s workspace only', async () => {
    const bot = await seedBot(pool, workspace.id, owner)
    const elsewhere = await seedBot(pool, other.id, owner)
    const file = async (userId: string, botId: string, name: string) => {
      const id = randomUUID()
      await pool.query(`INSERT INTO chat_attachments (id,"userId","botId",name,"mediaType",size,state,sha256,"inlineData","usedAt")
        VALUES ($1,$2,$3,$4,'image/png',2048,'ready',repeat('b',64),'\\x00',now())`, [id, userId, botId, name])
      return id
    }
    const mine = await file(owner, bot, 'screen.png')
    await file(teammate, bot, 'theirs.png')
    assert.deepEqual((await readBotChatUploads(pool, { ownerId: owner, workspaceId: workspace.id, botId: bot }))?.map(upload => upload.id), [mine])
    assert.deepEqual(await readBotChatUploads(pool, { ownerId: outsider, workspaceId: workspace.id, botId: bot }), [], 'nothing of anyone else')
    assert.equal(await readBotChatUploads(pool, { ownerId: owner, workspaceId: workspace.id, botId: elsewhere }), null, 'a Bot of another workspace')
    assert.equal(await readBotChatUploads(pool, { ownerId: owner, workspaceId: other.id, botId: bot }), null, 'the Bot read from another workspace')
  })
})
