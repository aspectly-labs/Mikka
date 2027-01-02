// Shared cleanup for DB tests that create a throwaway `*_e2e` database and
// drop it WITH (FORCE) afterwards.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Client, Pool, QueryResultRow } from 'pg'

type Admin = Pool | Client

const query = <R extends QueryResultRow = QueryResultRow>(admin: Admin, sql: string, values?: unknown[]) =>
  (admin as Pool).query<R>(sql, values as never[])

const createdByPool = new WeakMap<object, Map<string, string>>()
const databaseNamePattern = /^[a-z0-9_]+_e2e$/
const ownershipCommentPrefix = 'mikka-test-database:'

function assertTestDatabaseName(database: string) {
  if (!databaseNamePattern.test(database)) throw new Error('test database must use a safe *_e2e identifier')
}

function quoteIdentifier(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`
}

function quoteLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

/** Create a disposable database and persist positive same-run provenance on it. */
export async function createTestDatabase(admin: Admin, database: string, template?: string) {
  assertTestDatabaseName(database)
  if (template !== undefined && template !== 'template0') assertTestDatabaseName(template)
  const ownershipToken = `${ownershipCommentPrefix}${randomUUID()}`
  const statement = `CREATE DATABASE ${quoteIdentifier(database)}${template === undefined ? '' : ` TEMPLATE ${quoteIdentifier(template)}`}`
  const result = await query(admin, statement)
  if (result.command !== 'CREATE') throw new Error('database creation did not return a CREATE command tag')
  // Record the CREATE immediately, but cleanup still requires the persisted
  // marker. If tagging fails, it will therefore fail closed instead of dropping
  // a database whose current ownership cannot be proved.
  let created = createdByPool.get(admin)
  if (!created) { created = new Map(); createdByPool.set(admin, created) }
  created.set(database, ownershipToken)
  await query(admin, `COMMENT ON DATABASE ${quoteIdentifier(database)} IS ${quoteLiteral(ownershipToken)}`)
  return ownershipToken
}


const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Ends each pool and waits until every one of its client sockets has closed.
 * pg-pool's end() resolves once clients are asked to close, not once they are
 * gone. A FORCE drop in that gap kills a still-closing backend, and its FATAL
 * 57P01 ("terminating connection due to administrator command") reaches the
 * pool as an 'error' nobody listens for: an uncaught exception that fails
 * whichever test is running.
 */
export async function endPoolsAndWait(...pools: (Pool | null | undefined)[]) {
  await Promise.all(pools.filter((pool): pool is Pool => Boolean(pool)).map(async pool => {
    const open = pool.totalCount
    let removed = 0
    const closed = new Promise<void>(resolve => {
      if (!open) return resolve()
      pool.on('remove', () => { if (++removed >= open) resolve() })
    })
    await pool.end()
    // Bounded: a socket that never reports its end still falls to the backstop below.
    await Promise.race([closed, delay(5000)])
  }))
}

/**
 * Ends the test's own pools, waits for every client backend on the database
 * to exit (this also covers module-level pools the test ended itself), then
 * drops it WITH (FORCE). The name must be a test database (`*_e2e`).
 */
export async function dropTestDatabase(admin: Admin, database: string, ...pools: (Pool | null | undefined)[]) {
  assertTestDatabaseName(database)
  const ownershipToken = createdByPool.get(admin)?.get(database)
  if (!ownershipToken) throw new Error('dropTestDatabase requires same-run creation through createTestDatabase on this admin pool')
  const assertMarker = async () => {
    const { rows } = await query<{ ownership: string | null }>(admin,
      "SELECT shobj_description(oid, 'pg_database') AS ownership FROM pg_database WHERE datname=$1",
      [database],
    )
    if (rows[0]?.ownership !== ownershipToken) throw new Error(`refusing to drop ${database}: same-run ownership marker is absent or mismatched`)
  }
  await assertMarker()
  await endPoolsAndWait(...pools)
  for (let i = 0; i < 100; i++) {
    const { rowCount } = await query(admin, "SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND backend_type='client backend'", [database])
    if (!rowCount) break
    await delay(50)
  }
  // Recheck immediately before the destructive statement in case the name was
  // removed and recreated while pools were closing.
  await assertMarker()
  await query(admin, `DROP DATABASE ${quoteIdentifier(database)} WITH (FORCE)`)
  createdByPool.get(admin)?.delete(database)
}

export function requireDisposableDatabaseUrl(message = 'REQUIRE_DB=1 needs E2E_DATABASE_URL'): string | undefined {
  const url = process.env.E2E_DATABASE_URL
  if (url) {
    const parsed = new URL(url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) throw new Error('loopback only')
    if (!/^\/[a-z0-9_]+_e2e$/.test(parsed.pathname)) throw new Error('database name must end in _e2e')
    return url
  }
  if (process.env.REQUIRE_DB === '1') throw new Error(message)
  return undefined
}

export async function readOrderedMigrations() {
  const { readdir, readFile } = await import('node:fs/promises')
  const { orderMigrations } = await import('../../scripts/migration-order.mjs')
  const directory = new URL('../../drizzle/', import.meta.url)
  const files = orderMigrations((await readdir(directory)).filter(file => file.endsWith('.sql')))
  const readSql = (file: string) => readFile(new URL(file, directory), 'utf8')
  return { directory, files, readSql }
}

export async function openIsolatedTestDatabase(
  baseUrl: string,
  prefix: string,
  options: { max?: number; migrate?: boolean; observeCommits?: boolean } = {},
) {
  const { Pool } = await import('pg')
  const admin = new Pool({ connectionString: baseUrl, max: 1 })
  const database = `${prefix}_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(baseUrl)
  target.pathname = `/${database}`
  const pool = new Pool({ connectionString: target.toString(), max: options.max ?? 4 })
  try {
    if (options.observeCommits) {
      const { observePoolCommits } = await import('../../lib/db/commit-effects')
      observePoolCommits(pool)
    }
    if (options.migrate !== false) {
      const { files, readSql } = await readOrderedMigrations()
      for (const file of files) await pool.query(await readSql(file))
    }
    return { admin, database, target, url: target.toString(), pool }
  } catch (error) {
    await dropTestDatabase(admin, database, pool)
    await admin.end()
    throw error
  }
}

export async function openIsolatedDatabaseWithEnv(
  t: { after(fn: () => Promise<void>): void },
  baseUrl: string,
  prefix: string,
  options: { max?: number } = {},
) {
  const { admin, database, url, pool } = await openIsolatedTestDatabase(baseUrl, prefix, { max: options.max ?? 8 })
  const saved = {
    E2E_DATABASE_URL: process.env.E2E_DATABASE_URL,
    MIKKA_DATABASE_URL: process.env.MIKKA_DATABASE_URL,
    DATABASE_URL: process.env.DATABASE_URL,
  }
  const extraPools: (Pool | undefined)[] = []
  t.after(async () => {
    await dropTestDatabase(admin, database, pool, ...extraPools)
    assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0)
    await admin.end()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })
  Object.assign(process.env, { E2E_DATABASE_URL: url, MIKKA_DATABASE_URL: url, DATABASE_URL: url })
  return { pool, url, trackPools: (...pools: (Pool | undefined)[]) => { extraPools.push(...pools) } }
}

export function pgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  if ('code' in error && typeof error.code === 'string') return error.code
  return 'cause' in error ? pgErrorCode(error.cause) : undefined
}

export async function openSplitPoolTestDatabase(
  t: { after(fn: () => Promise<void>): void },
  baseUrl: string,
  prefix: string,
  options: {
    controlsMax?: number
    lockTimeoutMs?: number
    applicationPrefix?: string
    extraEnv?: Record<string, string> | ((url: string) => Record<string, string>)
    deleteEnv?: string[]
  } = {},
) {
  const { randomBytes } = await import('node:crypto')
  const { Pool } = await import('pg')
  const admin = new Pool({ connectionString: baseUrl, max: 1 })
  const database = `${prefix}_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  const isolated = new URL(baseUrl)
  isolated.pathname = `/${database}`
  const url = isolated.toString()
  const origin = 'http://localhost:3100'
  const appPrefix = options.applicationPrefix
  const poolOptions = `-c statement_timeout=10000 -c lock_timeout=${options.lockTimeoutMs ?? 3000}`
  const controls = new Pool({ connectionString: url, max: options.controlsMax ?? 1, ...(appPrefix ? { application_name: `${appPrefix}_control` } : {}) })
  const app = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3000, options: poolOptions, ...(appPrefix ? { application_name: `${appPrefix}_app` } : {}) })
  const workspace = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 3000, options: poolOptions, ...(appPrefix ? { application_name: `${appPrefix}_workspace` } : {}) })
  const globals = globalThis as unknown as { mikkaPool?: Pool; workspacePool?: Pool }
  const oldPools = { app: globals.mikkaPool, workspace: globals.workspacePool }
  const resolvedExtraEnv = typeof options.extraEnv === 'function' ? options.extraEnv(url) : options.extraEnv
  const envPatch: Record<string, string> = {
    E2E_DATABASE_URL: url, MIKKA_DATABASE_URL: url, DATABASE_URL: url,
    MIKKA_EDITION: 'cloud', MIKKA_BYOS_ENABLED: '1', BETTER_AUTH_URL: origin,
    MIKKA_PUBLIC_POSTHOG_KEY: '', NEXT_PUBLIC_POSTHOG_KEY: '',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
    ...resolvedExtraEnv,
  }
  const trackedKeys = new Set([...Object.keys(envPatch), ...(options.deleteEnv ?? [])])
  const prior = Object.fromEntries([...trackedKeys].map(key => [key, process.env[key]]))
  Object.assign(process.env, envPatch)
  for (const key of options.deleteEnv ?? []) delete process.env[key]
  globals.mikkaPool = app
  globals.workspacePool = workspace
  const cleanups: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup()
    globals.mikkaPool = oldPools.app
    globals.workspacePool = oldPools.workspace
    await dropTestDatabase(admin, database, app, workspace, controls)
    await admin.end()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })
  assert.equal(Math.floor(Number((await controls.query('SHOW server_version_num')).rows[0].server_version_num) / 10000), 17)
  const { files, readSql } = await readOrderedMigrations()
  for (const name of files) await controls.query(await readSql(name))
  return { url, origin, controls, app, workspace, onCleanup: (fn: () => Promise<void> | void) => { cleanups.push(fn) } }
}

