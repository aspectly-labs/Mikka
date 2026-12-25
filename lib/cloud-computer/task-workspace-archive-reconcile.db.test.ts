import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { basePath } from '@mikka/protocol/app-paths'
import { QUARTER_HOUR, runSchedule } from '@mikka/protocol/cron-schedule'
import { Pool } from 'pg'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'

const available = disposableDatabase()
if (!available && process.env.REQUIRE_DB === '1') throw new Error('Archive reconciliation requires disposable PostgreSQL')


test('a normal quarter-hour reconcile tick reclaims an expired archive with no other recovery due', {
  skip: !available, timeout: 60_000,
}, async t => {
  const target = new URL(process.env.E2E_DATABASE_URL!)
  const admin = new Pool({ connectionString: target.href, max: 1 })
  t.after(() => admin.end())
  const database = `archive_reconcile_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  target.pathname = `/${database}`
  const observer = new Pool({ connectionString: target.href, max: 1, connectionTimeoutMillis: 2_000 })
  let applicationPool: Pool | undefined, directoryPool: Pool | undefined
  try {
    const migrations = new URL('../../drizzle/', import.meta.url)
    for (const file of orderMigrations((await readdir(migrations)).filter(name => name.endsWith('.sql')))) {
      await observer.query(await readFile(new URL(file, migrations), 'utf8'))
    }

    const origin = 'https://archive-reconcile.fixture.invalid'
    const bucketOrigin = 'https://archive-storage.fixture.invalid'
    const bucketName = 'reconcile-fixture'
    const secret = randomBytes(32).toString('hex')
    const settings: Record<string, string | undefined> = {
      E2E_DATABASE_URL: target.href, MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
      CRON_SECRET: secret, S3_ENDPOINT: bucketOrigin, S3_BUCKET: bucketName,
      S3_ACCESS_KEY_ID: 'fixture-access', S3_SECRET_ACCESS_KEY: 'fixture-secret',
      NODE_ENV: 'test', MIKKA_EDITION: 'cloud', MIKKA_DEPLOYMENT_STAGE: 'development',
      VERCEL: undefined, VERCEL_ENV: undefined, MIKKA_DEPLOYMENT_ID: undefined,
      WORKFLOW_TARGET_WORLD: undefined, E2B_API_KEY: undefined,
    }
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
    })

    const allowedPaths = new Set<string>()
    const bucket = new Map<string, ArrayBuffer>()
    const deletedKeys: string[] = []
    let unexpectedOutbound = 0
    const storageTransport: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      const { origin: destination, pathname, search } = new URL(request.url)
      if (destination !== bucketOrigin || search || !allowedPaths.has(pathname)) {
        unexpectedOutbound++
        throw new Error('The archive fixture refuses external or unrelated storage requests')
      }
      if (request.method === 'PUT') {
        assert.equal(request.headers.get('if-none-match'), '*')
        if (bucket.has(pathname)) return new Response(null, { status: 412 })
        bucket.set(pathname, await request.arrayBuffer())
        return new Response(null, { status: 200 })
      }
      if (request.method === 'GET') {
        return new Response(bucket.get(pathname) ?? null, { status: bucket.has(pathname) ? 200 : 404 })
      }
      assert.equal(request.method, 'DELETE')
      deletedKeys.push(pathname)
      return new Response(null, { status: bucket.delete(pathname) ? 204 : 404 })
    }
    t.mock.method(globalThis, 'fetch', storageTransport)
    t.after(() => assert.equal(unexpectedOutbound, 0))

    applicationPool = (await import('../db')).pool
    directoryPool = (await import('../workspace-db')).workspacePool
    const { prepareTaskWorkspaceArchive, taskWorkspaceArchiveKey } = await import('./task-workspace-archive-store')
    const { factoryLifecycleEnabled } = await import('../factory/runtime')
    const { reconcileDue } = await import('../reconcile-due')
    const { routes } = await import('../../apps/api/generated/routes')
    const { createApiHandler } = await import('../../apps/api/src/application')
    const { seedIssue, seedUser, seedWorkspace } = await import('../../tests/support/workspace-admin-db')

    const ownerId = await seedUser(observer, 'archive-reconcile-owner')
    const { id: workspaceId } = await seedWorkspace(observer, ownerId, [{ userId: ownerId, role: 'admin' }])
    const issueId = await seedIssue(observer, ownerId, workspaceId, { registered: true })
    const scope = { ownerId, workspaceId, issueId, repositoryKey: 'v2/github.com/acme/archive-fixture' }
    // No Run or machine is seeded: the test must not become due through an
    // unrelated lease, model judgment, or machine lifecycle.
    const { taskWorkspaceArchivesDue } = await import('./task-workspace-archive-due')
    const due = () => taskWorkspaceArchivesDue(observer)
    assert.equal((await reconcileDue(observer, { factoryLifecycle: factoryLifecycleEnabled(), workspace: observer })).recovery, false)
    async function stage(text: string) {
      const bytes = new TextEncoder().encode(text)
      const id = randomUUID()
      const key = `/${bucketName}/${taskWorkspaceArchiveKey(scope, id)}`
      allowedPaths.add(key)
      await prepareTaskWorkspaceArchive(observer, scope, {
        id, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), headSha: 'a'.repeat(40),
      }, bytes)
      return { id, key, bytes }
    }
    const expired = await stage('Unpublished archive whose writer did not finish.')
    const future = await stage('Another staged archive is still within its reservation.')
    assert.equal(await due(), false, 'unexpired reservations are not due')
    assert.equal((await observer.query(`UPDATE task_workspace_archive_objects SET "expiresAt"=now()-interval '1 minute'
      WHERE id=$1 AND "headRunId" IS NULL AND "deletedAt" IS NULL`, [expired.id])).rowCount, 1)
    async function receipt(id: string) {
      const { rows: [row] } = await observer.query<{ expired: boolean; published: boolean; deletedAt: string | null }>(
        `SELECT "expiresAt"<=now() AS expired, "headRunId" IS NOT NULL AS published, "deletedAt"::text AS "deletedAt"
         FROM task_workspace_archive_objects WHERE id=$1`, [id],
      )
      assert.ok(row)
      return row
    }
    assert.deepEqual(await receipt(expired.id), { expired: true, published: false, deletedAt: null })
    const futureBefore = await receipt(future.id)
    assert.deepEqual(futureBefore, { expired: false, published: false, deletedAt: null })

    const route = routes.find(entry => entry.template === '/api/cron/reconcile')
    assert.ok(route)
    const application = createApiHandler([route])
    let reconcileCalls = 0
    const deviceSweeps: unknown[] = []
    const dispatch: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      assert.equal(url.origin, origin)
      if (url.pathname === route.path) {
        reconcileCalls++
        const response = await application.fetch(request)
        const summary = await response.clone().json() as { recoveryCounts?: { sessions?: unknown } }
        deviceSweeps.push(summary.recoveryCounts?.sessions ?? null)
        return response
      }
      // These two sibling deliveries have no role in archive retention.
      assert.ok([`${basePath}/api/cron/ops-monitor`, `${basePath}/api/cron/briefings`].includes(url.pathname))
      return Response.json({})
    }
    const scheduledTime = Date.UTC(2026, 0, 1, 0, 15)
    const tick = () => runSchedule(QUARTER_HOUR, { MIKKA_URL: origin + basePath, CRON_SECRET: secret }, dispatch, scheduledTime)
    function assertFutureBytes() {
      const bytes = bucket.get(future.key)
      assert.ok(bytes)
      assert.deepEqual(new Uint8Array(bytes), future.bytes)
    }

    assert.equal(await tick(), 200)
    assert.equal(reconcileCalls, 1, 'the native schedule actually reached mounted reconcile')
    assert.deepEqual(deviceSweeps, [null], 'archive-only work does not run the unrelated device-session sweep')
    assert.deepEqual(deletedKeys, [expired.key], 'the scheduled path deletes only the due abandoned archive')
    assert.equal(bucket.has(expired.key), false)
    const retired = await receipt(expired.id)
    assert.ok(retired.deletedAt, 'the same archive receipt is retired after the object DELETE')
    assert.deepEqual(await receipt(future.id), futureBefore)
    assertFutureBytes()
    assert.equal(await due(), false, 'the tombstone removes archive-only due work')

    assert.equal(await tick(), 200)
    assert.equal(reconcileCalls, 2)
    assert.deepEqual(deviceSweeps, [null, null])
    assert.deepEqual(deletedKeys, [expired.key], 'replaying the tick sends no additional object DELETE')
    assert.deepEqual(await receipt(expired.id), retired)
    assert.deepEqual(await receipt(future.id), futureBefore)
    assertFutureBytes()
  } finally {
    await dropTestDatabase(admin, database, observer, applicationPool, directoryPool)
  }
})
