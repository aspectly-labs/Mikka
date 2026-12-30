import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { runtimeEnv } from '../../../lib/env/runtime.mjs'

/**
 * `pnpm dev` is the one command a developer should need. Two things used to be
 * manual and failed later with an opaque error instead: a database (nothing
 * created or migrated it, so the first request died on a missing table) and the
 * official UI overlay (a public checkout serves only the sign-in documents, and
 * signing in then threw `SERVER_DOCUMENT_CANNOT_LOAD_WORKSPACE` from inside a
 * React boundary). This module decides both before any server starts and says
 * in one line what it did.
 */

/** Loopback only: a development server never creates or migrates a remote database. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export const DEFAULT_DEVELOPMENT_DATABASE = 'postgres://postgres@127.0.0.1:5432/mikka_dev'

function isLoopback(url) {
  try {
    const target = new URL(url)
    return ['postgres:', 'postgresql:'].includes(target.protocol) && LOOPBACK.has(target.hostname)
  } catch { return false }
}

/** A database URL the environment already names wins; nothing is rewritten. */
export function configuredDatabase(env) {
  const named = env.MIKKA_DATABASE_URL ?? env.DATABASE_URL
  return named?.trim() ? { url: named.trim(), source: 'environment' } : null
}

function connect(databaseUrl) {
  return new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3000 })
}

async function reachable(databaseUrl) {
  const pool = connect(databaseUrl)
  try { await pool.query('select 1'); return true }
  catch { return false }
  finally { await pool.end().catch(() => {}) }
}

async function ensureDatabase(databaseUrl) {
  const target = new URL(databaseUrl)
  const name = target.pathname.replace(/^\//, '')
  if (!name) return false
  const server = new URL(databaseUrl)
  server.pathname = '/postgres'
  const pool = connect(server.toString())
  try {
    const found = await pool.query('select 1 from pg_database where datname = $1', [name])
    if (found.rowCount) return false
    await pool.query(`create database "${name.replace(/"/g, '""')}"`)
    return true
  } finally { await pool.end().catch(() => {}) }
}

function migrated(databaseUrl) {
  const pool = connect(databaseUrl)
  return pool.query('select 1 from information_schema.tables where table_name = $1', ['schema_migrations'])
    .then(result => result.rowCount > 0)
    .catch(() => false)
    .finally(() => pool.end().catch(() => {}))
}

function migrate(root, databaseUrl) {
  execFileSync(process.execPath, ['scripts/migrate.mjs'], {
    cwd: root, stdio: 'inherit',
    env: { ...runtimeEnv(), DATABASE_URL: databaseUrl, MIKKA_DATABASE_URL: databaseUrl, MIGRATE: '1' },
  })
}

/**
 * Decides the database and the overlay, and returns the environment every child
 * process gets. Throws a readable error instead of letting the first request
 * fail: an unreachable local PostgreSQL, or a database URL that is not loopback.
 */
export async function prepareDevelopment({ root, env = runtimeEnv(), log = () => {} } = {}) {
  const configured = configuredDatabase(env)
  const databaseUrl = configured?.url ?? DEFAULT_DEVELOPMENT_DATABASE
  // A URL the developer named is theirs: migrate it, but say out loud that it is
  // not this machine. The default is loopback, so the silent path is the safe one.
  if (configured && !isLoopback(databaseUrl)) log(`[dev] MIKKA_DATABASE_URL is not loopback (${new URL(databaseUrl).hostname}); this server will use it as given`)

  const serverUp = await reachable(databaseUrl)
  if (!serverUp) {
    const serverOnly = new URL(databaseUrl)
    serverOnly.pathname = '/postgres'
    if (!(await reachable(serverOnly.toString()))) throw new Error(
      `DEV_DATABASE_UNREACHABLE: no PostgreSQL at ${new URL(databaseUrl).host}. Start one (brew services start postgresql@17) or set MIKKA_DATABASE_URL.`)
    if (!isLoopback(databaseUrl)) throw new Error(
      `DEV_DATABASE_MISSING: ${new URL(databaseUrl).pathname.slice(1)} does not exist on ${new URL(databaseUrl).host}; \`pnpm dev\` creates a database only on this machine. Create it, or set MIKKA_DATABASE_URL.`)
  }

  const created = serverUp ? false : await ensureDatabase(databaseUrl)
  if (created) log(`[dev] created database ${new URL(databaseUrl).pathname.slice(1)}`)
  if (created) {
    log('[dev] applying migrations')
    migrate(root, databaseUrl)
  } else if (!(await migrated(databaseUrl))) {
    // A database this process did not create belongs to whoever named it: a CI
    // runner migrates its own, and a restricted role cannot even see the ledger
    // that would say so. Migrating it from here failed with a plain "relation
    // already exists" and took the server down before it listened, so name the
    // command instead of guessing at the schema.
    log(`[dev] the schema of ${new URL(databaseUrl).pathname.slice(1)} is not this process's to migrate; run \`pnpm migrate\` if it is out of date`)
  }

  const overlayDirectory = env.MIKKA_UI_OVERLAY_DIR?.trim() || (existsSync(join(root, '.hosted-ui')) ? '.hosted-ui' : '')
  const overlay = overlayStatus(root, overlayDirectory)
  for (const line of overlay.notes) log(`[dev] ${line}`)

  return {
    env: {
      ...env,
      MIKKA_DATABASE_URL: databaseUrl,
      DATABASE_URL: databaseUrl,
      E2E_DATABASE_URL: env.E2E_DATABASE_URL ?? databaseUrl,
      // Local test mode checks every database URL before raising signup limits.
      ...(isLoopback(databaseUrl) ? { MIKKA_LOCAL_TEST_ACCOUNTS: env.MIKKA_LOCAL_TEST_ACCOUNTS ?? '1' } : {}),
      ...(overlayDirectory ? { MIKKA_UI_OVERLAY_DIR: overlayDirectory } : {}),
    },
    databaseUrl,
    overlay,
  }
}

/** What the frontend will be able to render, decided before the server starts. */
export function overlayStatus(root, directory) {
  if (!directory) return {
    installed: false,
    notes: ['no .hosted-ui checkout: this server renders the sign-in, consent and handoff documents only. Clone aspectly-labs/Mikka-frontend to .hosted-ui for the full workspace.'],
  }
  const absolute = directory.startsWith('/') ? directory : join(root, directory)
  if (!existsSync(absolute)) return {
    installed: false,
    notes: [`MIKKA_UI_OVERLAY_DIR points at ${directory}, which does not exist; the workspace will not render.`],
  }
  if (!existsSync(join(absolute, 'node_modules'))) return {
    installed: false,
    missingDependencies: true,
    notes: [`${directory} has no node_modules; installing its locked workspace dependencies.`],
  }
  return { installed: true, notes: [`serving the official UI from ${directory}`] }
}

/** The overlay is a separate pnpm project: the parent workspace must not claim it. */
export function installOverlay(absolute) {
  execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'], { cwd: absolute, stdio: 'inherit' })
}
