import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedPersonalWorkspace, seedUser, seedWorkRun } from './support/workspace-admin-db'

test('task dispatch locks preserve concurrency, serialization and database ownership', { skip: !dbUrl }, async t => {
  await (await import('./support/coordinator-wake')).isolateCoordinatorWakes(t)
  const { pool } = await import('../lib/db')
  const { dispatchToTask } = await import('../lib/thread-dispatch')
  const { createRequestDatabaseScope } = await import('../lib/db/request-scope')
  const { withTaskDispatchLock } = await import('../lib/task-dispatch-lock')
  t.after(() => pool.end())
  const userId = await seedUser(pool, 'dispatch-concurrency')
  const workspaceId = await seedPersonalWorkspace(pool, userId)
  const agentId = await seedAgent(pool, userId)
  const issues = await Promise.all(Array.from({ length: 5 }, () => seedIssue(pool, userId, workspaceId)))
  await t.test('five independent personal tasks can enter admission without exhausting its APP pool', async () => {
    const results = await Promise.allSettled(issues.map(issueId => dispatchToTask(userId, issueId, {
      start: async () => ({ runId: await seedWorkRun(pool, { userId, agentId, workspaceId, issueId }) }),
    })))
    for (const result of results) assert.equal(result.status, 'fulfilled', result.status === 'rejected' ? String(result.reason) : undefined)
  })
  await t.test('another connection cannot take the same task lock before the owner commits', async () => {
    await withTaskDispatchLock(userId, issues[0], async () => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const key = JSON.stringify(['task-thread', userId, issues[0]])
        const { rows: [result] } = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [key])
        assert.equal(result.acquired, false, 'same-task serialization survives across database connections')
        await client.query('ROLLBACK')
      } finally { client.release() }
    })
  })
  await t.test('a failed admission rolls back and releases its task lock', async () => {
    const failure = new Error('synthetic admission failure')
    await assert.rejects(withTaskDispatchLock(userId, issues[1], async () => { throw failure }), error => error === failure)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const key = JSON.stringify(['task-thread', userId, issues[1]])
      const { rows: [result] } = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired', [key])
      assert.equal(result.acquired, true)
      await client.query('ROLLBACK')
    } finally { client.release() }
  })
  await t.test('coordinator replay follows the committed request when the primary changes', async t => {
    const { seedFactoryDevice } = await import('./helpers/factory-resource-boundary')
    const { githubAppStub, connectGitHub } = await import('./support/github-app-stub')
    const { workspacePool } = await import('../lib/workspace-db')
    const byos = process.env.MIKKA_BYOS_ENABLED
    process.env.MIKKA_BYOS_ENABLED = '1'
    const github = githubAppStub()
    t.after(async () => {
      github.restore()
      if (byos === undefined) delete process.env.MIKKA_BYOS_ENABLED
      else process.env.MIKKA_BYOS_ENABLED = byos
      await workspacePool.end()
    })
    let duringDecision: (() => Promise<void>) | undefined
    t.mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: {
      invokeDecision: async () => {
        await duringDecision?.()
        return { answers: new Map([['new_thread', { type: 'predicate', name: 'new_thread', probability: 1 }]]), execution: {} }
      },
    } })
    const { dispatchRun } = await import('../workflows/coordinator/steps')
    const botId = await seedBoundBot(pool, workspaceId, userId)
    const { deviceId, repoId } = await seedFactoryDevice(pool, userId, workspaceId)
    const repo = `mikka-ci/factory-${repoId}`
    await connectGitHub(github, userId, '9860083', [repo])
    const begin = async () => {
      const issueId = await seedIssue(pool, userId, workspaceId)
      const input = { issueId, target: { deviceId }, repo, readOnly: true, model: { harness: 'codex' as const } }
      const result = await dispatchRun(userId, { ...input, requestKey: randomUUID() }, undefined, botId)
      assert.ok('runId' in result && 'threadId' in result, JSON.stringify(result))
      const sourceEventId = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
        VALUES ($1,$2,$3,$4,'user_message',$5,'{"text":"Start over on the laptop."}',now())`, [sourceEventId, userId, botId, issueId, sourceEventId])
      return { result, request: { ...input, sourceEventId, requestKey: `dispatch:${randomUUID()}`, note: 'Check the tests.' } }
    }
    await t.test('a legacy continuation replay delivers no duplicate message and queues no third run', async () => {
      const { result: parent, request } = await begin()
      const deliver = () => dispatchRun(userId, request, undefined, botId)
      await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [parent.runId])
      const next = await deliver()
      assert.ok('runId' in next && 'continuesRunId' in next && next.continuesRunId === parent.runId, JSON.stringify(next))
      const legacy = await pool.query(`UPDATE factory_events SET request=request-'command'
        WHERE request->>'key'=$1 AND result->>'runId'=$2`, [`thread:${parent.runId}:${request.requestKey}`, next.runId])
      assert.equal(legacy.rowCount, 1)
      const suffix = request.requestKey.slice('dispatch:'.length)
      assert.partialDeepStrictEqual(await dispatchRun(userId, { ...request, requestKey: suffix, note: undefined }, undefined, botId),
        { thread: 'message', status: 'alreadyWorking' })
      assert.partialDeepStrictEqual(await dispatchRun(userId, { ...request, sourceEventId: undefined }, undefined, botId),
        { error: 'factoryReplayMismatch' })
      const replay = { thread: 'existing', runId: next.runId, threadId: parent.threadId }
      assert.partialDeepStrictEqual(await deliver(), replay)
      assert.equal((await pool.query('SELECT 1 FROM run_messages WHERE "runId"=$1', [next.runId])).rowCount, 0)
      await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [next.runId])
      assert.partialDeepStrictEqual(await deliver(), replay)
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [request.issueId])).rowCount, 2)
    })
    await t.test('an approved duplicate sees its winner before reconsidering a now-offline device', async () => {
      const { result: parent, request } = await begin()
      const deliver = () => dispatchRun(userId, { ...request, newThread: true }, undefined, botId)
      duringDecision = async () => {
        duringDecision = undefined
        assert.partialDeepStrictEqual(await deliver(), { thread: 'new', replacedThreadId: parent.threadId })
        await pool.query('UPDATE devices SET "sessionClosedAt"=clock_timestamp() WHERE id=$1', [deviceId])
        assert.deepEqual(await (await import('../lib/dispatch-target')).targetDevice(pool, userId, deviceId), { error: 'unavailable' })
      }
      const replay = await deliver()
      const { rows } = await pool.query('SELECT id,status,"stopRequestedAt" FROM agent_runs WHERE "issueId"=$1 ORDER BY "createdAt"', [request.issueId])
      assert.deepEqual(rows.map(row => row.status), ['stopped', 'queued'])
      assert.equal(rows[1].stopRequestedAt, null)
      assert.partialDeepStrictEqual(replay, { thread: 'existing', runId: rows[1].id })
    })
  })
  await t.test('request database routing owns the lock and closes both pools', async () => {
    const name = `dispatch_${randomUUID().replaceAll('-', '')}_e2e`
    const target = new URL(dbUrl!)
    target.pathname = `/${name}`
    await pool.query(`CREATE DATABASE "${name}"`)
    const { Client } = await import('pg')
    const ended: Promise<unknown>[] = []
    const end = Client.prototype.end
    const observeEnd = t.mock.method(Client.prototype, 'end', function(this: InstanceType<typeof Client>, ...args: unknown[]) {
      if (this.database === name) ended.push(once(this, 'end'))
      return Reflect.apply(end, this, args)
    })
    const request = createRequestDatabaseScope(target.toString())
    const key = JSON.stringify(['task-thread', userId, issues[2]])
    try {
      await request.run(() => withTaskDispatchLock(userId, issues[2], async () => {
        const { rows } = await pool.query(`SELECT a.datname FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE l.locktype='advisory' AND l.granted AND l.objsubid=1
            AND l.classid=((hashtextextended($1,0)>>32)&4294967295)::oid
            AND l.objid=(hashtextextended($1,0)&4294967295)::oid`, [key])
        assert.deepEqual(rows, [{ datname: name }], 'the lock must use the effective request database, never the default')
      }))
      await request.close()
      // Pool.end drops logical owners before their asynchronous socket ends.
      await Promise.all(ended)
      const { rows: [result] } = await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1', [name])
      assert.equal(result.n, 0, 'scope shutdown ends its business and derived task-lock connections')
    } finally {
      await request.close()
      await Promise.all(ended)
      observeEnd.mock.restore()
      await pool.query(`DROP DATABASE "${name}"`)
    }
  })
})
