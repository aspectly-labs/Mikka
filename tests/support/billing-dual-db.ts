import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { createTestDatabase, dropTestDatabase } from './drop-test-database'
import { disposableDatabase, isE2eTarget } from '../helpers/e2e-target.mjs'

const execFileAsync = promisify(execFile)

export type BillingDualDatabase = {
  appDatabaseUrl: string
  workspaceDatabaseUrl: string
  ownerId: string
  workspaceId: string
  close(): Promise<void>
}

/**
 * APP/WS billing acceptance owns two disposable databases. It deliberately
 * does not use the test-account pool: that pool requires all three configured
 * URLs to be identical and must keep its DATABASE_FALLBACK_MISMATCH guard.
 */
export async function createBillingDualDatabase(): Promise<BillingDualDatabase> {
  const shared = process.env.E2E_DATABASE_URL
  if (!shared || !disposableDatabase() || process.env.MIKKA_DATABASE_URL !== shared || process.env.DATABASE_URL !== shared || !isE2eTarget(shared)) {
    throw new Error('Billing dual-database fixtures require the unchanged shared loopback *_e2e guard before allocating private databases')
  }
  const admin = new Pool({ connectionString: shared, max: 2 })
  const suffix = randomUUID().replaceAll('-', '')
  const appName = `billing_app_${suffix.slice(0, 20)}_e2e`
  const workspaceName = `billing_ws_${suffix.slice(20, 40)}_e2e`
  let appCreated = false
  let workspaceCreated = false
  try {
    await createTestDatabase(admin, appName, 'template0')
    appCreated = true
    await createTestDatabase(admin, workspaceName, 'template0')
    workspaceCreated = true
    const app = new URL(shared)
    app.pathname = `/${appName}`
    const workspace = new URL(shared)
    workspace.pathname = `/${workspaceName}`
    const { E2E_DATABASE_URL: _e2e, ORVILO_DATABASE_URL: _orvilo, MIKKA_DATABASE_URL_UNPOOLED: _direct, ...inherited } = process.env
    // Migrations run as a child so the parent process keeps its shared guard
    // and never points the application pools at different targets.
    await execFileAsync(process.execPath, ['scripts/migrate.mjs'], {
      cwd: new URL('../..', import.meta.url),
      env: { ...inherited, MIKKA_DATABASE_URL: app.href, DATABASE_URL: workspace.href, MIGRATE: '1', REQUIRE_DB: '1' },
      maxBuffer: 16 * 1024 * 1024,
    })
    const ownerId = `billing-dual-owner-${randomUUID()}`
    const workspaceId = randomUUID()
    return {
      appDatabaseUrl: app.href,
      workspaceDatabaseUrl: workspace.href,
      ownerId,
      workspaceId,
      async close() {
        try {
          const results = await Promise.allSettled([
            dropTestDatabase(admin, appName),
            dropTestDatabase(admin, workspaceName),
          ])
          const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Billing fixture cleanup failed')
          const remaining = await admin.query('SELECT datname FROM pg_database WHERE datname=ANY($1::text[])', [[appName, workspaceName]])
          if (remaining.rowCount) throw new Error('Billing fixture databases remain after cleanup')
        } finally { await admin.end() }
      },
    }
  } catch (error) {
    if (workspaceCreated) await dropTestDatabase(admin, workspaceName)
    if (appCreated) await dropTestDatabase(admin, appName)
    await admin.end()
    throw error
  }
}
