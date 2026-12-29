import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assertE2eTarget } from './helpers/e2e-target.mjs'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import { ownLiveRuntime } from './support/live-runtime'
import { dbUrl, seedUser } from './support/workspace-admin-db'

test('retired tasks reject dispatch and stay out of thread links and mixed task history', { skip: !dbUrl, timeout: 120_000 }, async t => {
  assertE2eTarget(dbUrl)
  await ownLiveRuntime(t)
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { overrideDeploymentSwitch } = await import('../lib/deployment-switches')
  overrideDeploymentSwitch('factoryRouting', true)
  overrideDeploymentSwitch('factoryLifecycle', true)
  t.after(async () => {
    overrideDeploymentSwitch('factoryRouting', undefined)
    overrideDeploymentSwitch('factoryLifecycle', undefined)
    await Promise.all([pool.end(), workspacePool.end()])
  })
  const { factoryStore: store } = await import('../lib/factory/server')
  const { readFactoryFlow } = await import('../lib/factory/public-flow')
  const { readThreadFactoryTaskId } = await import('../lib/factory/thread-task-read')
  const { queueFactoryTask } = await import('../lib/factory/task-dispatch')
  const { readFactoryActivity } = await import('../lib/factory/activity')
  const { readFactoryTaskView } = await import('../lib/factory/public-task')
  const { readFactoryExecutionView } = await import('../lib/factory/execution-view')
  const userId = await seedUser(pool, 'factory-stage')
  const workspaceId = await seedFixtureWorkspace(pool, userId)
  const issueId = randomUUID()
  const { rows: [issue] } = await pool.query(`INSERT INTO issues (id,"userId","workspaceId","ownershipState",scope,title,content,status,priority)
    VALUES ($1,$2,$3,'bound','workspace','Current Factory stages','{}','todo','normal') RETURNING *`, [issueId, userId, workspaceId])
  const route = async () => {
    const sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload)
      VALUES ($1::uuid,$2,$3,'user_message',$1::text,'{"text":"current stage fixture"}')`, [sourceEventId, userId, issueId])
    const request = { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Current stage fixture' }
    const { task } = await store.route(userId, request)
    return { request, task }
  }
  const latest = () => readThreadFactoryTaskId(pool, { viewerId: userId, ownerId: userId, issueId, workspaceId, issue })
  const { task } = await route()
  assert.equal(await latest(), task.id)
  await pool.query('UPDATE factory_attempts SET position=2 WHERE id=$1', [task.attemptId])
  await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
    VALUES ($1,$2,'monitor',1,1,'passed',$3,'Retired check')`, [randomUUID(), task.id, randomUUID()])
  const snapshot = await store.read(userId, task.id)
  assert.deepEqual(snapshot.attempts.map(row => row.id), [task.attemptId])
  assert.deepEqual(snapshot.checks, [])
  assert.deepEqual((await readFactoryFlow(pool, task)).stages, ['implement'])
  const activity = await readFactoryActivity(pool, store, userId, task.id)
  assert.deepEqual(activity.timeline.attempts.map(row => row.id), [task.attemptId])
  const execution = await readFactoryExecutionView(pool, store, userId, task.id)
  assert.deepEqual(execution.executions.map(row => row.attemptId), [task.attemptId])
  const view = await readFactoryTaskView(pool, store, userId, task.id)
  assert.equal(view.history.total, 0, 'only the retired attempt had a bound run')

  const retired = await route()
  assert.equal(await latest(), retired.task.id)
  await pool.query(`UPDATE factory_tasks SET stage='monitor',status='passed' WHERE id=$1`, [retired.task.id])
  await pool.query(`UPDATE factory_attempts SET stage='monitor',status='passed' WHERE id=$1`, [retired.task.attemptId])
  assert.equal(await latest(), null, 'the rejected newest task must not resurrect an earlier thread binding')
  assert.deepEqual((await store.listForIssue(userId, issueId)).tasks.map(row => row.id), [task.id])
  assert.deepEqual((await store.listPublicForIssue(userId, issueId)).tasks.map(row => row.id), [task.id])
  const denied = { code: 'factoryNotFound' }
  await assert.rejects(store.read(userId, retired.task.id), denied)
  await assert.rejects(store.route(userId, retired.request), denied)
  await assert.rejects(store.retry(userId, { taskId: retired.task.id, revision: retired.task.revision }, randomUUID(), 'Retry'), denied)
  const tx = await pool.connect()
  try { await assert.rejects(store.readFlowTask(tx, userId, retired.task.id), denied) }
  finally { tx.release() }
  await assert.rejects(queueFactoryTask(pool, userId, {
    issueId, botId: null, agentId: randomUUID(), deviceRepoId: randomUUID(),
    queue: async () => assert.fail('a retired passed task cannot create a new dispatch'),
  }), denied)
  const { rows } = await pool.query(`SELECT stage,status,revision FROM factory_tasks WHERE "issueId"=$1 ORDER BY "createdAt",id`, [issueId])
  assert.deepEqual(rows, [task, { ...retired.task, stage: 'monitor', status: 'passed' }].map(({ stage, status, revision }) => ({ stage, status, revision })))
})
