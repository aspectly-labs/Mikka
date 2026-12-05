import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertMvpEnvironment, MVP_ORIGIN } from '../tests/mvp/isolated-env.mjs'
import { startMvpServices } from '../tests/mvp/services.mjs'
import { MVP_DECISION_KEY } from '../tests/mvp/transport.mjs'
import { finishMvpResources, indexMvpResource } from '../tests/mvp/retention.mjs'
import { Pool } from 'pg'
import { loadEnvironment } from './test-accounts/environment.mjs'
import { TestAccountPool } from './test-accounts/pool.mjs'

assertMvpEnvironment()
const environment = await loadEnvironment()
const accountsDatabase = new Pool({ connectionString: process.env.E2E_DATABASE_URL, max: 1 })
try {
  // This registered, isolated database is shared by the ordered CI stages:
  // five DB safety cases and two HTTP safety cases quarantine their pairs;
  // three MVP cases retain theirs, and ordinary browser flows reuse two pairs.
  // Pooled selection/settings cases keep business data unchanged; performance
  // uses its own register() fixture. prepare() creates metadata slots only, never
  // users, and neither replenishes a failed lease nor reclaims quarantined data.
  await new TestAccountPool(accountsDatabase, environment).prepare({ pairs: 5 + 2 + 3 + 2 })
} finally { await accountsDatabase.end() }
const database = new URL(process.env.E2E_DATABASE_URL)
await indexMvpResource('database-target', `${database.hostname}:${database.port || '5432'}${database.pathname}`)
await startMvpServices()
const workflowDirectory = await mkdtemp(join(tmpdir(), 'mikka-mvp-workflow-'))
await indexMvpResource('workflow-directory', workflowDirectory)
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const preload = fileURLToPath(new URL('../tests/mvp/preload.mjs', import.meta.url))
// The readiness probe and the browser must use the same configured HTTP authority.
const { hostname, port } = new URL(MVP_ORIGIN)
const child = spawn(process.execPath, ['--import', preload, 'scripts/start-app.mjs', '--hostname', hostname, '--port', port], {
  cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit',
  env: { ...process.env, MIKKA_LITELLM_MASTER_KEY: MVP_DECISION_KEY, MIKKA_LITELLM_URL: 'http://127.0.0.1:3191/litellm',
    MIKKA_BYOS_ENABLED:'1',MIKKA_BYOS_WORKER_BINARY:fileURLToPath(new URL('../tests/mvp/subscription-worker.mjs',import.meta.url)),
    MIKKA_BYOS_INFISICAL_ORIGIN:'http://127.0.0.1:3191',MIKKA_BYOS_INFISICAL_PROJECT:'mvp-synthetic',MIKKA_BYOS_INFISICAL_ENVIRONMENT:'test',
    MIKKA_BYOS_INFISICAL_PATH:'/custody',MIKKA_BYOS_ACCESS_INFISICAL_PATH:'/access',MIKKA_BYOS_INFISICAL_TOKEN:'mvp-synthetic-custody',MIKKA_BYOS_ACCESS_INFISICAL_TOKEN:'mvp-synthetic-access',MIKKA_BYOS_VALIDATED_MODEL_ROUTES:'codex_cpa',
    GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    WORKFLOW_TARGET_WORLD: 'local', WORKFLOW_LOCAL_BASE_URL: `${MVP_ORIGIN}/mikka`, WORKFLOW_LOCAL_DATA_DIR: workflowDirectory },
})
const childDone = new Promise(resolve => {
  child.once('exit', code => resolve(code ?? 0))
  child.once('error', () => resolve(1))
})
let closing = false
async function close() {
  if (closing) return
  closing = true
  await finishMvpResources()
}
process.on('SIGTERM', () => { void close() })
process.on('SIGINT', () => { void close() })
void childDone.then(async code => { await close(); process.exitCode = code })
