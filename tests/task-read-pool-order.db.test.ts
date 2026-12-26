import './fixtures/scope-request-runtime.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import test, { mock } from 'node:test'
import { Pool, type PoolClient } from 'pg'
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
  let readersReleased = Promise.withResolvers<void>()
  const writersReleased = Promise.withResolvers<void>()
  let lock: PoolClient | undefined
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
    const { enterprisePrincipal } = await import('../lib/enterprise/principal')
    let sessionId: string | undefined
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { RouteRequest } = await import('../lib/server-runtime/server')
    const { seedFixtureWorkspace } = await import('./helpers/task-workspace')
    const owner = `task-pool-${suffix}`
    await app.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$1||\'@example.invalid\',true,now(),now())', [owner])
    const workspaceId = await seedFixtureWorkspace(workspace, owner, 'team')
    const peer = `task-reader-${suffix}`
    await app.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$1||'@example.invalid',true,now(),now())`, [peer])
    await workspace.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$2||'@example.invalid','member','active')`, [workspaceId, peer])
    const invoke = async <T>(work: () => Promise<T>, viewer = owner): Promise<T> => {
      const scope = createRequestScope(new RouteRequest('http://127.0.0.1/mikka'))
      return runRequestScope(scope, async () => {
        try { return await actAs({ id: viewer, [tokenWorkspace]: workspaceId,
          [enterprisePrincipal]: sessionId ? { kind: 'session', sessionId } : undefined }, work) }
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
    const peerRead = invoke(() => actions.getIssue(rows[0].id), peer)
    requests.push(peerRead)
    for (const row of rows.slice(1, 5)) requests.push(invoke(() => actions.getIssue(row.id)))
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
    // The shared task is still readable, but the waiting peer has lost steering.
    await lock.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1`, [rows[0].id])
    await lock.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
      VALUES('task',$1,'account',$2,ARRAY['canReadContent'])`, [rows[0].id, peer])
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
    const peerResult = await peerRead
    assert.ok('issue' in peerResult && peerResult.issue)
    assert.equal(peerResult.issue.canSteer, false)
    assert.deepEqual((await app.query('SELECT revision,count(*)::int n FROM issues WHERE id=ANY($1::uuid[]) GROUP BY revision ORDER BY revision', [rows.map(row => row.id)])).rows,
      [{ revision: 1, n: 5 }, { revision: 2, n: 5 }])

    // The enterprise guard uses raw APP queries. It must reuse the occupied
    // read transaction too, while checking the current session after a wait.
    armed = false
    const organizationId = randomUUID()
    sessionId = randomUUID()
    await workspace.query('INSERT INTO mikka_organizations(id,name,"createdBy") VALUES($1,\'Pool guard fixture\',$2)', [organizationId, owner])
    await workspace.query('INSERT INTO mikka_organization_workspaces("workspaceId","organizationId") VALUES($1,$2)', [workspaceId, organizationId])
    await workspace.query('UPDATE mikka_workspaces SET "twoFactorRequiredAt"=now() WHERE id=$1', [workspaceId])
    await app.query('INSERT INTO session(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now()-interval \'1 hour\',now())', [sessionId, randomUUID(), owner])
    for (const revoke of [false, true]) {
      readerEntries = 0
      readersReleased = Promise.withResolvers<void>()
      lock = await app.connect()
      await lock.query('BEGIN')
      await lock.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) FOR UPDATE', [rows.slice(0, 5).map(row => row.id)])
      const heldPid = Number((await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid)
      armed = true
      const reading = rows.slice(0, 5).map(row => invoke(() => actions.getIssue(row.id)))
      requests.push(...reading)
      const all = Promise.allSettled(reading)
      await waitFor(() => readerEntries === 5, 'five enterprise entry guards must finish')
      readersReleased.resolve()
      await waitFor(async () => Number((await app!.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1 AND $2=ANY(pg_blocking_pids(pid))', [names[0], heldPid])).rows[0].n) === 5,
        'five enterprise reads must reach the held APP locks')
      if (revoke) await app.query('UPDATE session SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [sessionId])
      await lock.query('COMMIT'); lock.release(); lock = undefined
      const withinBudget = await Promise.race([all.then(() => true), delay(2_000, false, { signal: t.signal })])
      const answers = await all
      assert.equal(withinBudget, true, 'fresh Org/MFA checks must not acquire a sixth APP connection')
      for (const answer of answers) {
        assert.equal(answer.status, 'fulfilled')
        if (answer.status !== 'fulfilled') continue
        if (revoke) assert.deepEqual(answer.value, { error: 'issueNotFound', params: undefined })
        else assert.ok('issue' in answer.value && answer.value.issue)
      }
      assert.equal(appPool.waitingCount, 0)
      assert.equal(workspacePool.waitingCount, 0)
      t.diagnostic(JSON.stringify({ enterpriseRawAppReuse: true, sessionRevokedAfterAppWait: revoke, attempts: answers.length, withinBudget }))
    }
    assert.deepEqual((await app.query('SELECT revision,count(*)::int n FROM issues WHERE id=ANY($1::uuid[]) GROUP BY revision ORDER BY revision', [rows.map(row => row.id)])).rows,
      [{ revision: 1, n: 5 }, { revision: 2, n: 5 }], 'enterprise reads and refusals have no write side effects')
  } finally {
    readersReleased.resolve(); writersReleased.resolve()
    if (lock) { await lock.query('ROLLBACK'); lock.release() }
    await Promise.allSettled(requests)
    accessMock?.restore()
    const { builtinGateway } = await import('../lib/builtin-gateway/runtime')
    await builtinGateway()?.stop()
    await Promise.allSettled([appPool?.end(), workspacePool?.end(), app?.end(), workspace?.end()])
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    for (const name of names) await dropTestDatabase(admin, name)
    await admin.end()
  }
})
