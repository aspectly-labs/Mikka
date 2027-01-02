// The actual built app and ephemeral CI database are required for these probes.
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import pg from 'pg'
import { validateTarget, parseSummary, checkSummary } from './run-db-tests.mjs'
import { localDatabaseTarget, localTestAccountsMode } from './test-accounts/database-target.mjs'
import { roleTargetUrl } from '../tests/helpers/e2e-target.mjs'

validateTarget(process.env)
const { origin, hostname, port } = new URL('http://localhost:3100')
// Outside Actions each probe asserts it connects as its own role. In local
// test-account mode (docs/test-accounts.md) they are created or reused on the
// loopback *_e2e database with a fresh password per run; Actions keeps e2e.
const ROLES = { query: 'factory192', question: 'factoryquestions192', cycle: 'factorycycle192' }
async function probeDatabaseUrls(env) {
  const base = env.E2E_DATABASE_URL
  if (!localTestAccountsMode(env)) return { query: base, question: base, cycle: base }
  localDatabaseTarget(base)
  const admin = new pg.Client({ connectionString: base })
  await admin.connect()
  try {
    const urls = {}
    for (const [probe, role] of Object.entries(ROLES)) {
      const password = randomBytes(16).toString('hex')
      const exists = (await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount > 0
      await admin.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN NOSUPERUSER PASSWORD ${admin.escapeLiteral(password)}`)
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`)
      for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) await admin.query(`GRANT ALL ON ALL ${kind} IN SCHEMA public TO ${role}`)
      // A probe role must never be able to step outside its grants.
      const { rows: [check] } = await admin.query('SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1', [role])
      if (!check || check.rolsuper || check.rolcreaterole || check.rolcreatedb) throw new Error(`${role} must be a plain login role`)
      urls[probe] = roleTargetUrl(base, role, password)
    }
    return urls
  } finally {
    await admin.end()
  }
}
const urls = await probeDatabaseUrls(process.env)
const probes = [
  ['tests/factory-query-http.test.ts', urls.query, { FACTORY_QUERY_LOCAL_HTTP: '1', FACTORY_QUERY_HTTP_ORIGIN: origin, FACTORY_QUERY_DATABASE_URL: urls.query }],
  ['tests/factory-question-http.test.ts', urls.question, { FACTORY_QUESTION_LOCAL_HTTP: '1', FACTORY_QUESTION_HTTP_ORIGIN: origin, FACTORY_QUESTION_DATABASE_URL: urls.question }],
  ['tests/factory-check-api-http.test.ts', urls.question],
  ['tests/factory-execution-claim-http.test.ts', urls.question],
  ['tests/factory-monitor-cycle-http.test.ts', urls.cycle, { FACTORY_CYCLE_LOCAL_HTTP: '1', FACTORY_CYCLE_HTTP_ORIGIN: origin, FACTORY_CYCLE_TEST_URL: urls.cycle }],
]
// These rollout gates belong to this already-validated ephemeral test process.
// The built question endpoints exercise the same enabled consumers as dispatch.
// Locally the built server's auth origin is this runner's own origin (bootstrap-local exports :3000 for development).
const factoryEnv = {
  ...process.env, MIKKA_BYOS_ENABLED: '1', MIKKA_FACTORY_ROUTING_ENABLED: '1', MIKKA_FACTORY_LIFECYCLE_ENABLED: '1',
  ...(localTestAccountsMode(process.env) ? { BETTER_AUTH_URL: origin } : {}),
  // Device claims issue real model grants, but the tests never execute a model.
  WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
  MIKKA_LITELLM_URL: 'http://127.0.0.1:1', MIKKA_LITELLM_MASTER_KEY: randomBytes(32).toString('hex'),
}
const server = spawn(process.execPath, ['scripts/start-app.mjs', '--hostname', hostname, '--port', port], { stdio: 'inherit', env: factoryEnv })
try {
  let ready = false
  for (let attempt = 0; attempt < 60; attempt++) {
    if (server.exitCode !== null) throw new Error('Built application exited before readiness')
    try { ready = (await fetch(`${origin}/mikka/sign-in`)).ok } catch {}
    if (ready) break
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  if (!ready) throw new Error('Built application did not become ready')
  for (const [file, database, settings] of probes) {
    // Every in-process reader and writer must run as the probe's own restricted role.
    const env = {
      ...factoryEnv, ...settings, BETTER_AUTH_URL: origin, E2E_DATABASE_URL: database,
      MIKKA_DATABASE_URL: database, DATABASE_URL: database, ORVILO_DATABASE_URL: database,
    }
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', './tests/support/server-only.mjs', '--import', 'tsx', '--test-timeout=120000', '--test', file], { encoding: 'utf8', env, maxBuffer: 16 << 20 })
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    const error = checkSummary(file, result.status, parseSummary(`${result.stdout}\n${result.stderr}`))
    if (error) throw new Error(error)
  }
} finally {
  if (server.exitCode === null) {
    const closed = once(server, 'close')
    server.kill('SIGTERM')
    await closed
  }
}
