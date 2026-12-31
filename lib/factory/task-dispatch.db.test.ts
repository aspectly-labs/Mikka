import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Pool, type QueryResult } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import { seedFactoryDevice } from '../../tests/helpers/factory-resource-boundary'
import { ALLOWED_MODEL } from '../../tests/support/allowed-model'
import { seedWorkerAssignments } from '../../tests/support/worker-routing'
import { seedBoundBot, seedIssue } from '../../tests/support/workspace-admin-db'
import { ownLiveRuntime } from '../../tests/support/live-runtime'
import { requireProjectResourceLease } from '../project-resources/store'

const dbURL = disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined
if (process.env.REQUIRE_DB === '1') assert.ok(dbURL, 'actual isolated PostgreSQL is required')

// Observe the real APP checkout. Only the driver fault cases change a response,
// after PostgreSQL has acquired both advisory locks on the actual connection.
function observe(pool: Pool, owner: string, workspaceId: string, fault?: (rows: QueryResult[]) => unknown, failRollback = false) {
  const calls: string[] = [], released: boolean[] = []
  const database = {
    query: pool.query.bind(pool),
    connect: async () => {
      requireProjectResourceLease(owner, workspaceId)
      const client = await pool.connect()
      return new Proxy(client, { get(target, key) {
        if (key === 'query') return async (query: string | {text: string}, ...args: unknown[]) => {
          const statement = typeof query === 'string' ? query : query.text
          calls.push(statement)
          if (failRollback && statement === 'ROLLBACK') throw new Error('lost rollback response')
          const result = await Reflect.apply(target.query, target, [query, ...args])
          if (statement.includes('factory-host-dispatch')) {
            assert.equal(args.length, 0, 'native simple protocol')
            if (fault) return fault(result)
          }
          return result
        }
        if (key === 'release') return (discard = false) => { released.push(discard); target.release(discard) }
        return Reflect.get(target, key)
      } })
    },
  } as Pool
  return { database, calls, released }
}

test('Factory admission and replay hold their real Workspace and APP locks in order', { skip: !dbURL, timeout: 30000 }, async t => {
  assert.equal(new URL(dbURL!).hostname, '127.0.0.1')
  const byos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  await ownLiveRuntime(t)
  const { pool: applicationPool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const { queueFactoryTask } = await import('./task-dispatch')
  const { queueFactoryRun } = await import('../agent-runs')
  const pool = new Pool({ connectionString: dbURL, max: 4 })
  t.after(async () => {
    if (byos === undefined) delete process.env.MIKKA_BYOS_ENABLED
    else process.env.MIKKA_BYOS_ENABLED = byos
    await Promise.all([applicationPool.end(), workspacePool.end(), pool.end()])
  })
  const owner = "owner'\\; SELECT 'not SQL' --" + randomUUID()
  await pool.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())',
    [owner, 'Dispatch lock fixture', `${randomUUID()}@example.invalid`])
  const workspaceId = await seedFixtureWorkspace(workspacePool, owner, 'team')
  const botId = await seedBoundBot(pool, workspaceId, owner)
  const { agentId, repoId, deviceId } = await seedFactoryDevice(pool, owner, workspaceId)
  const { rows: [connection] } = await pool.query('SELECT id FROM byos_connections WHERE "ownerId"=$1 AND "workspaceId"=$2', [owner, workspaceId])
  await seedWorkerAssignments(pool, { ownerId: owner, workspaceId }, {
    place: 'device', agentId, deviceId, harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'subscription', connectionId: connection.id },
  }, ['planner'])
  const issueId = await seedIssue(pool, owner, workspaceId), sourceEventId = randomUUID()
  await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
    VALUES ($1,$2,$3,$4,'user_message',$5,'{"text":"Plan a regression test."}',now())`, [sourceEventId, owner, botId, issueId, sourceEventId])
  const { factoryRunModel } = await import('../agent-runs-dispatch')
  const selection = await factoryRunModel(owner, botId, agentId, {}, undefined, undefined, 'spec', issueId)
  const queue = t.mock.fn((...args: Parameters<import('./dispatch').FactoryQueue>) => queueFactoryRun(...args, undefined, selection))
  const command = { workspaceId, botId, eventId: sourceEventId, key: randomUUID(), creation: false as const, fingerprint: randomUUID() }
  const request = { issueId, botId, sourceEventId, agentId, deviceRepoId: repoId, key: command.key, command, needsSpec: true, selection, queue }
  const first = await queueFactoryTask(pool, owner, request)
  const keys = [JSON.stringify(['factory-host-dispatch', owner, issueId]), JSON.stringify([owner, issueId])]
  const available = async (db: Pool, key: string) =>
    (await db.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS free', [key])).rows[0].free as boolean

  await t.test('quoted keys block peers in one ordered round trip after BEGIN, then release on replay commit', async () => {
    const { database, calls, released } = observe(pool, owner, workspaceId)
    const blocker = await pool.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [keys[1]])
    const pending = queueFactoryTask(database, owner, request)
    const deadline = Date.now() + 3000
    try {
      while (await available(pool, keys[0]) && Date.now() < deadline) await delay(5)
      assert.equal(await available(pool, keys[0]), false, 'first APP lock held while waiting for the second')
      for (const key of ['mikka-team-relations', `project-resources:${workspaceId}`])
        assert.equal(await available(workspacePool, key), false, 'Workspace resource locks precede APP')
    } finally {
      await blocker.query('COMMIT')
      blocker.release()
      assert.deepEqual(await pending, { ...first, replayed: true, pending: false })
    }
    assert.equal(calls[0], 'BEGIN')
    assert.match(calls[1], /^SELECT pg_advisory_xact_lock.*factory-host-dispatch.*;\s+SELECT pg_advisory_xact_lock/s)
    assert.equal(calls.filter(sql => sql.startsWith('SELECT pg_advisory_xact_lock(')).length, 1)
    assert.equal(calls.at(-1), 'COMMIT')
    assert.deepEqual(released, [false])
    for (const key of keys) assert.equal(await available(pool, key), true)
  })

  await t.test('malformed driver batches roll back before any receipt or task is read', async () => {
    const corruptions: ((rows: QueryResult[]) => unknown)[] = [
      ([one]) => one, ([one]) => [one], rows => [...rows, rows[0]], ([one, two]) => [{ ...one, command: 'UPDATE' }, two],
      ([one, two]) => [one, { ...two, rows: [] }], ([one, two]) => [{ ...one, rows: [null] }, two],
    ]
    for (const corrupt of corruptions) {
      const { database, calls, released } = observe(pool, owner, workspaceId, corrupt)
      await assert.rejects(queueFactoryTask(database, owner, request), /Invalid Factory dispatch locks/)
      assert.deepEqual(calls.slice(2), ['ROLLBACK'])
      assert.deepEqual(released, [false])
      for (const key of keys) assert.equal(await available(pool, key), true)
    }
  })

  for (const discard of [false, true]) await t.test(`lock failure preserves its identity with discard=${discard}`, async () => {
    const failure = new Error('driver failed to read locks')
    const { database, calls, released } = observe(pool, owner, workspaceId, () => { throw failure }, discard)
    await assert.rejects(queueFactoryTask(database, owner, request), error => error === failure)
    assert.deepEqual(calls.slice(2), ['ROLLBACK'])
    assert.deepEqual(released, [discard])
  })

  await t.test('missing issue or suspended membership refuses a committed request before APP checkout', async () => {
    const { database, calls, released } = observe(pool, owner, workspaceId)
    await assert.rejects(queueFactoryTask(database, owner, { ...request, issueId: randomUUID() }), { code: 'factoryNotFound' })
    await workspacePool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, owner])
    await assert.rejects(queueFactoryTask(database, owner, request), { code: 'factoryNotFound' })
    assert.deepEqual(calls, [])
    assert.deepEqual(released, [])
  })
  assert.equal(queue.mock.callCount(), 1)
  const rows = await pool.query(`SELECT r.id,a.stage FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id
    JOIN factory_events e ON e."taskId"=a."taskId" AND e.result->>'runId'=r.id::text AND e.request->>'key'=$1
    WHERE r."userId"=$2 AND r."issueId"=$3`, [request.key, owner, issueId])
  assert.deepEqual(rows.rows, [{ id: first.runId, stage: 'spec' }])
})
