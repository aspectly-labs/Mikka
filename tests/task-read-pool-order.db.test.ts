import './fixtures/scope-request-runtime.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import test, { mock } from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(disposableDatabase(process.env, url), 'loopback *_e2e only')
if (process.env.REQUIRE_DB === '1') assert.ok(url, 'task pool-order regression requires PostgreSQL')

test('task reads and writes acquire separate Workspace and APP pools in one order', { skip: !url, timeout: 90_000 }, async t => {
  const suffix = randomUUID().replaceAll('-', '')
  const names = [`task_read_app_${suffix}_e2e`, `task_read_ws_${suffix}_e2e`]
  const admin = new Pool({ connectionString: url, max: 2 })
  const targets = names.map(name => { const target = new URL(url!); target.pathname = `/${name}`; return target.toString() })
  const original = { DATABASE_URL: process.env.DATABASE_URL, MIKKA_DATABASE_URL: process.env.MIKKA_DATABASE_URL }
  let app: Pool | undefined, workspace: Pool | undefined
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  let accessMock: ReturnType<typeof mock.module> | undefined
  const readersReleased = Promise.withResolvers<void>(), writersReleased = Promise.withResolvers<void>()
  let lock: Awaited<ReturnType<Pool['connect']>> | undefined
  const requests: Promise<unknown>[] = []
  try {
    for (const name of names) await createTestDatabase(admin, name, 'template0')
    process.env.MIKKA_DATABASE_URL = targets[0]
    process.env.DATABASE_URL = targets[1]
    await promisify(execFile)(process.execPath, ['scripts/migrate.mjs'], {
      env: { ...process.env, MIGRATE: '1', VERCEL_ENV: '' }, timeout: 45_000, maxBuffer: 8 << 20,
    })
    app = new Pool({ connectionString: targets[0], max: 2 })
    workspace = new Pool({ connectionString: targets[1], max: 1 })
    const { pool } = await import('../lib/db'); appPool = pool
    const workspaceModule = await import('../lib/workspace-db'); workspacePool = workspaceModule.workspacePool
    assert.equal(appPool.options.max, 5)
    assert.equal(workspacePool.options.max, 5)
    assert.equal(appPool.options.connectionTimeoutMillis, 10_000)
    assert.equal(workspacePool.options.connectionTimeoutMillis, 10_000)

    // Pause only after the real entry ACL has read both databases. No identity,
    // membership, resource grant, SQL result or authorization is mocked.
    const access = await import('../lib/issue-access')
    let readerEntries = 0, writerEntries = 0, armed = false
    accessMock = mock.module('../lib/issue-access', { namedExports: { ...access,
      requireIssueAccessWithoutBody: async (...args: Parameters<typeof access.requireIssueAccessWithoutBody>) => {
        const value = await access.requireIssueAccessWithoutBody(...args)
        if (armed) { readerEntries++; await readersReleased.promise }
        return value
      },
      requireIssueAccess: async (...args: Parameters<typeof access.requireIssueAccess>) => {
        const value = await access.requireIssueAccess(...args)
        if (armed) { writerEntries++; await writersReleased.promise }
        return value
      },
    } })
    const actions = await import('../app/actions/issues')
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { RouteRequest } = await import('../lib/server-runtime/server')
    const { seedFixtureWorkspace } = await import('./helpers/task-workspace')
    const owner = `task-pool-${suffix}`
    await app.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$1||\'@example.invalid\',true,now(),now())', [owner])
    const workspaceId = await seedFixtureWorkspace(workspace, owner)
    const invoke = async <T>(work: () => Promise<T>): Promise<T> => {
      const scope = createRequestScope(new RouteRequest('http://127.0.0.1/mikka'))
      return runRequestScope(scope, async () => {
        try { return await actAs({ id: owner, [tokenWorkspace]: workspaceId }, work) }
        finally { await scope.after.finish() }
      })
    }
    const rows: { id: string; revision: number; content: object }[] = []
    for (let i = 0; i < 10; i++) {
      const result = await invoke(() => actions.saveIssue({ workspaceId, title: `Pool fixture ${i}`, content: { type: 'doc' }, status: 'todo', priority: 'normal' }))
      assert.ok('issue' in result && result.issue)
      assert.ok(result.issue.issuedIdentifier, 'avoid unrelated legacy identifier repair after the entry barrier')
      rows.push(result.issue)
    }
    const waitFor = async (predicate: () => boolean | Promise<boolean>, message: string) => {
      const until = Date.now() + 4_000
      while (!await predicate()) {
        assert.ok(Date.now() < until, message)
        await delay(10, undefined, { signal: t.signal })
      }
    }
    lock = await app.connect()
    await lock.query('BEGIN')
    await lock.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) FOR UPDATE', [rows.slice(0, 5).map(row => row.id)])
    const blocker = Number((await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid)
    armed = true
    for (const row of rows.slice(0, 5)) requests.push(invoke(() => actions.getIssue(row.id)))
    for (const row of rows.slice(5)) requests.push(invoke(() => actions.saveIssue({ id: row.id, revision: row.revision, title: 'Saved once', content: row.content, status: 'todo', priority: 'normal' })))
    // Attach handlers before deliberately exposing a checkout timeout.
    const settled = Promise.allSettled(requests)
    await waitFor(() => readerEntries === 5 && writerEntries === 5, 'all ten real entry ACLs must complete')
    readersReleased.resolve()
    await waitFor(async () => Number((await app!.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1 AND $2=ANY(pg_blocking_pids(pid))', [names[0], blocker])).rows[0].n) === 5,
      'five readers must own APP connections while waiting for the real task locks')
    writersReleased.resolve()
    await waitFor(() => appPool!.waitingCount >= 5 || workspacePool!.waitingCount >= 5, 'writer acquisition must reach one of the bounded pools')
    const snapshot = async () => ({
      appWaiting: appPool!.waitingCount, workspaceWaiting: workspacePool!.waitingCount,
      activity: (await admin.query(`SELECT CASE datname WHEN $1 THEN 'app' ELSE 'workspace' END AS pool,
        state, wait_event_type, wait_event, count(*)::int AS count FROM pg_stat_activity
        WHERE datname=ANY($2::text[]) AND pid<>$3 GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`, [names[0], names, blocker])).rows,
    })
    const beforeUnlock = await snapshot()
    await lock.query('COMMIT')
    lock.release(); lock = undefined
    let completed = false
    void settled.then(() => { completed = true })
    await delay(200, undefined, { signal: t.signal })
    const afterUnlock = await snapshot()
    const completedAfter200ms = completed
    const timely = await Promise.race([settled.then(() => true), delay(2_000, false, { signal: t.signal })])
    const outcomes = await settled
    const successes = outcomes.filter(outcome => outcome.status === 'fulfilled' && typeof outcome.value === 'object' && outcome.value !== null && 'issue' in outcome.value).length
    t.diagnostic(JSON.stringify({ beforeUnlock, afterUnlock, completedAfter200ms, timely, successes,
      outcomes: outcomes.map(outcome => outcome.status === 'rejected' ? { status: 'rejected', message: outcome.reason instanceof Error ? outcome.reason.message : 'unknown' }
        : { status: 'fulfilled', error: (outcome.value as { error?: string }).error ?? null }) }))
    assert.equal(timely, true, 'reads and writes must finish without a cross-pool checkout timeout after releasing the only SQL blocker')
    assert.equal(successes, 10)
    assert.deepEqual((await app.query('SELECT revision,count(*)::int n FROM issues WHERE id=ANY($1::uuid[]) GROUP BY revision ORDER BY revision', [rows.map(row => row.id)])).rows,
      [{ revision: 1, n: 5 }, { revision: 2, n: 5 }])
  } finally {
    readersReleased.resolve(); writersReleased.resolve()
    if (lock) { await lock.query('ROLLBACK'); lock.release() }
    await Promise.allSettled(requests)
    accessMock?.restore()
    const { builtinGateway } = await import('../lib/builtin-gateway/runtime')
    await builtinGateway()?.stop()
    await Promise.allSettled([appPool?.end(), workspacePool?.end(), app?.end(), workspace?.end()])
    Object.assign(process.env, original)
    for (const name of names) await dropTestDatabase(admin, name)
    await admin.end()
  }
})
