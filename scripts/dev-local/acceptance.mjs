import { submitEveMessage } from '../acceptance/eve-session.mjs'
// HTTP + real daemon acceptance. Never import Playwright or impersonate CI.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import pg from 'pg'
import { assertDevLocal } from './guard.mjs'
import { createAcceptanceCheck } from './acceptance-check.mjs'
import { bootstrapEnvironment, recordRunnerEvidenceSecrets } from '../test-accounts/bootstrap.mjs'
import { acquireTestAccounts, recordAuthenticationSecrets } from '../test-accounts/session.mjs'
import { TestAccountPool } from '../test-accounts/pool.mjs'
import { verifyMailbox } from './mailbox-acceptance.mjs'
import { verifyWorkerMailbox } from './worker-mailbox-acceptance.mjs'
import { assertHandoffConfiguration, verifyFactoryHandoff } from './factory-handoff-acceptance.mjs'
import { verifyFactoryWatchdog } from './factory-watchdog-acceptance.mjs'
import { verifyWorkspaceGovernance } from './workspace-governance-acceptance.mjs'
import { verifyBotPlan } from './bot-plan-acceptance.mjs'
import { verifyBotGoal } from './bot-goal-acceptance.mjs'
import { assertFlashTestModel, assertTestModelRequest } from '../test-model-policy.mjs'
import { prepareCloudAcceptance } from '../e2b/cloud-acceptance-release.mjs'
import { REPOSITORY_KEY } from '../../tests/mvp/isolated-env.mjs'

const root = resolve(import.meta.dirname, '../..')
const selectedItems = process.env.LOCAL_LOOP_ITEMS?.split(',') ?? ['1', '2', '3', '4', '5', '6', '7']
assert.notEqual(process.env.MIKKA_LOCAL_LIVE_MODELS, '1', 'Local acceptance requires scripted LiteLLM; live models are forbidden')
assert.ok(selectedItems.length && selectedItems.every(item => /^(?:[1-9]|1[0-3])$/.test(item)) && new Set(selectedItems).size === selectedItems.length, 'LOCAL_LOOP_ITEMS must be unique item numbers 1–13')
const needsDaemon = selectedItems.some(item => ['1', '2', '3', '7', '9', '10'].includes(item))
const needsModels = selectedItems.some(item => item !== '11')
// Keep the daemon Unix socket below Linux's 108-byte pathname limit even in
// the separate fixed acceptance checkout. Evidence retains the full runId.
const runId = randomUUID(), directory = resolve(root, '.cache/dev-local', `acceptance-${runId.replaceAll('-', '').slice(0, 16)}`)
// Unix sockets have a fixed platform path bound independent of checkout depth.
// This run owns the short private directory; its location remains in runtime evidence.
const daemonDataRoot = resolve(tmpdir(), `mikka-loop-${runId}`)
const progressFile = resolve(root, '.cache/dev-local/progress.jsonl')
const started = Date.now(), children = [], secrets = new Set(), expectedChildExits = new WeakSet()
const completedItems = []
const cleanupHooks = [], daemonDirectories = [join(daemonDataRoot, 'daemon')]
let cloudRelease, cloudApiKey, pool, accounts, environment, runtime, localStackChild, secondDaemonPromise, activeStep, cleanupPromise, sourceFingerprint, serviceFailure, releaseHold, output = '', daemonCode, interrupted = false
async function fingerprint() {
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'app', 'lib', 'packages', 'scripts', 'agents', 'drizzle', 'package.json', 'pnpm-lock.yaml'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).sort()
  const hash = createHash('sha256')
  for (const path of paths) { hash.update(`${path}\0`); hash.update(await readFile(join(root, path)).catch(() => Buffer.from('[deleted]'))) }
  return hash.digest('hex')
}
const redact = value => {
  let result = String(value)
  for (const secret of secrets) if (secret) result = result.replaceAll(secret, '[redacted]')
  return result.replace(/(?:postgres(?:ql)?:\/\/)[^\s"']+/gi, '[database]').replace(/(?:orv_|mkw_)[A-Za-z0-9_-]+/g, '[credential]').replace(/(authorization|cookie|api.?key|password|secret)\s*[:=]\s*[^\s,]+/gi, '$1=[redacted]')
}
/**
 * The cache directories stay private, but a daemon run as MIKKA_DEV_DAEMON_USER
 * (root acceptance) must pass through them to its own data directory: they are
 * created traverse-only (0711), never listable, and account/session files stay
 * 0600 inside their own 0700 store. One left 0700 by an earlier run gets the same bit.
 */
async function privateDirectory(path) {
  const daemonUser = process.getuid?.() === 0 && process.env.MIKKA_DEV_DAEMON_USER
  await mkdir(path, { recursive: true, mode: daemonUser ? 0o711 : 0o700 })
  if (daemonUser) await chmod(path, 0o711)
}
async function progress(step, status, detail) {
  const entry = { at: new Date().toISOString(), runId, step, status, elapsedMs: Date.now() - started, ...(detail ? { detail: redact(detail) } : {}) }
  await appendFile(progressFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  console.log(`${step} ${status}${detail ? `: ${redact(detail)}` : ''}`)
}
async function step(name, timeout, action) {
  activeStep = name
  await progress(name, 'start')
  const controller = new AbortController()
  const heartbeat = setInterval(() => { void progress(name, 'heartbeat') }, 15_000)
  let timer
  try {
    const result = await Promise.race([action(controller.signal), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error(`${name}: timeout after ${timeout}ms`)) }, timeout) })])
    await progress(name, 'ok')
    return result
  } catch (error) {
    await progress(name, 'fail', error.message)
    throw error
  } finally { clearTimeout(timer); clearInterval(heartbeat) }
}
async function until(signal, predicate) {
  for (;;) {
    signal.throwIfAborted()
    if (interrupted) throw new Error('Acceptance interrupted')
    if (serviceFailure) throw serviceFailure
    const result = await predicate()
    if (result) return result
    await delay(250, undefined, { signal })
  }
}
function child(command, args, env = process.env, persistent = false) {
  const processChild = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  children.push(processChild)
  processChild.on('error', () => { if (persistent && !cleanupPromise) serviceFailure = new Error('An owned acceptance service could not start') })
  processChild.once('exit', (code, signal) => {
    if (persistent && !cleanupPromise && !expectedChildExits.has(processChild)) serviceFailure = new Error(`An owned acceptance service exited (${signal ?? code}); inspect the redacted service log`)
  })
  const capture = data => {
    const chunk = data.toString()
    const code = /Your code:\s*([A-Z0-9-]+)/.exec(chunk)?.[1]
    if (code) { daemonCode = code; secrets.add(code) }
    const safe = redact(chunk)
    output = (output + safe).slice(-24_000)
    void appendFile(join(directory, 'services.log'), safe, { mode: 0o600 }).catch(() => {})
  }
  processChild.stdout.on('data', capture); processChild.stderr.on('data', capture)
  return processChild
}
async function command(args) {
  const job = child(process.execPath, args)
  const status = await new Promise((done, reject) => { job.once('exit', done); job.once('error', reject) })
  assert.equal(status, 0, `CLI ${args[0]} exited ${status}`)
}
async function json(account, path, body, method = body ? 'POST' : 'GET') {
  await assertTestModelRequest(new Request(`http://127.0.0.1${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }))
  const response = await account.request(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  if (!response.ok) {
    const value = await response.json().catch(() => null)
    // Keep stable public refusal codes in failure evidence, never response
    // bodies (which may contain account data or provider diagnostics).
    const code = typeof value?.error === 'string' && /^(?:factory|github)[A-Z][A-Za-z0-9]{1,70}$/.test(value.error)
      ? value.error : 'acceptanceHttpFailure'
    throw Object.assign(new Error(`${method} ${path}: HTTP ${response.status} (${code})`), { code, status: response.status })
  }
  return response.json()
}
async function sendMessage(account, text, submissionId) {
  const modelResponse = await account.request('/api/mobile/model')
  assert.ok(modelResponse.ok, 'Cannot verify the test bot model before submitting a prompt')
  assertFlashTestModel((await modelResponse.json()).current?.modelId)
  return submitEveMessage(account, null, text, submissionId, { expectedOwnerId: account.userId })
}
const query = async (sql, values = []) => (await pool.query(sql, values)).rows
const run = async id => {
  const current = (await query('SELECT r.*,p.status AS publication,p."pullRequest" FROM agent_runs r LEFT JOIN run_publications p ON p."runId"=r.id WHERE r.id=$1 AND r."userId"=$2', [id, accounts.owner.userId]))[0]
  if (current) assertFlashTestModel(current.agentDefinition?.model)
  return current
}

async function dispatch(name, text, signal) {
  // Sequential acceptance items must not race a previous runtime-notification
  // turn: eve may fold adjacent queued input, and task creation authority must
  // remain bound to this item's own user-message source event.
  await until(signal, async () => (await json(accounts.owner, '/api/coordinator/messages')).working === false ? true : null)
  const since = new Date()
  await sendMessage(accounts.owner, `${text}\n验收标记：${runId}-${name}`, randomUUID())
  const created = await until(signal, async () => (await query('SELECT id FROM agent_runs WHERE "userId"=$1 AND "createdAt">=$2 AND prompt LIKE $3 ORDER BY "createdAt" DESC LIMIT 1', [accounts.owner.userId, since, `%${runId}-${name}%`]))[0])
  await progress(name, 'run-created', created.id)
  return created.id
}
async function terminal(id, signal) {
  return until(signal, async () => { const current = await run(id); return ['succeeded', 'failed', 'stopped', 'cancelled'].includes(current?.status) ? current : null })
}
async function observations() {
  const response = await fetch('http://127.0.0.1:3191/observations', { signal: AbortSignal.timeout(10_000) })
  assert.ok(response.ok, 'local GitHub observations unavailable')
  return response.json()
}

async function setup() {
  assertDevLocal(process.env)
  assert.ok(Number(process.versions.node.split('.')[0]) >= 22, 'Use Node 22 or newer')
  for (const name of ['CI', 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT', 'GITHUB_RUN_ID']) assert.ok(!process.env[name], 'Local acceptance must not impersonate CI')
  await privateDirectory(directory)
  if (needsDaemon) await privateDirectory(daemonDataRoot)
  for (const name of ['BETTER_AUTH_SECRET', 'DEEPSEEK_API_KEY', 'INFISICAL_CLIENT_SECRET']) if (process.env[name]) secrets.add(process.env[name])
  const existing = process.argv.includes('--existing')
  if (selectedItems.includes('8') && !existing) {
    // The cloud leg is explicitly selected. Enable its existing host gates
    // before starting the owned server, keeping all targets on the local DB.
    process.env.MIKKA_BYOS_ENABLED = '1'
  }
  const origin = process.env.LOCAL_LOOP_ORIGIN ?? `http://localhost:${process.env.MIKKA_DEV_PORT ?? '3110'}`
  assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname), 'Only loopback app targets are allowed')
  const driverRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const cloud = prepareCloudAcceptance({ root, items: selectedItems })
  if (cloud) {
    cloudRelease = cloud.release
    cloudApiKey = cloud.apiKey
    if (cloudApiKey) secrets.add(cloudApiKey)
  }
  if (selectedItems.includes('9') || selectedItems.includes('10')) {
    assertHandoffConfiguration({ existing, platform: process.platform, revision: driverRevision, expectedSource: process.env.LOCAL_LOOP_EXPECTED_SOURCE_SHA })
  }
  // An attached runner can contain reviewed harness changes. Bind auth/DB
  // attestation to the existing server's descriptor, recording driver code
  // separately; bootstrap and account acquisition still verify that binding.
  const previous = process.env.MIKKA_TEST_ENVIRONMENT_FILE ? await readFile(process.env.MIKKA_TEST_ENVIRONMENT_FILE, 'utf8').then(JSON.parse, () => null) : null
  if (existing) assert.ok(previous, '--existing requires the owning environment descriptor')
  const revision = existing ? previous.deploymentSha : driverRevision
  assert.match(revision, /^[a-f0-9]{40}$/, 'The owning server revision must be immutable')
  sourceFingerprint = await fingerprint()
  if (!existing) {
    const source = new URL(process.env.E2E_DATABASE_URL)
    secrets.add(decodeURIComponent(source.password))
    const databaseName = `mikka_loop_${runId.replaceAll('-', '').slice(0, 12)}_e2e`
    const adminUrl = new URL(source); adminUrl.pathname = '/postgres'
    const admin = new pg.Pool({ connectionString: adminUrl.href, max: 1 })
    try { await admin.query(`CREATE DATABASE "${databaseName}"`) } finally { await admin.end() }
    source.pathname = `/${databaseName}`
    for (const key of ['E2E_DATABASE_URL', 'MIKKA_DATABASE_URL', 'DATABASE_URL']) process.env[key] = source.href
    delete process.env.ORVILO_DATABASE_URL
    process.env.BETTER_AUTH_SECRET ||= randomBytes(32).toString('base64url')
    secrets.add(process.env.BETTER_AUTH_SECRET)
    process.env.MIKKA_DEV_PORT = new URL(origin).port
    process.env.MIKKA_DEV_DAEMON_DIR = join(daemonDataRoot, 'daemon')
    await step('migrate', 180_000, () => command(['--import', 'tsx', 'scripts/setup-e2e-db.mjs']))
  }
  process.env.BETTER_AUTH_URL = origin
  process.env.E2E_BASE_URL = origin
  process.env.MIKKA_TEST_DEPLOYMENT_SHA = revision
  process.env.MIKKA_TEST_ENVIRONMENT_FILE ||= join(directory, 'environment.json')
  pool = new pg.Pool({ connectionString: process.env.E2E_DATABASE_URL, max: 3, statement_timeout: 10_000, connectionTimeoutMillis: 5_000 })
  // Existing mode can reuse a previously bootstrapped descriptor; a fresh DB
  // can be adopted only before any account exists, as enforced by bootstrap.
  environment = await bootstrapEnvironment({ connectionString: process.env.E2E_DATABASE_URL, origin, deploymentSha: revision, id: previous?.id ?? `local-loop-${runId}`, outputFile: process.env.MIKKA_TEST_ENVIRONMENT_FILE,
    authorizeDatabase: async (database, descriptor) => {
      assert.equal((await database.query('SELECT current_database() AS name')).rows[0].name, descriptor.database.name)
      assert.ok(descriptor.database.name.endsWith('_e2e'))
    },
  })
  if (!existing || process.env.BETTER_AUTH_SECRET) await recordRunnerEvidenceSecrets(environment)
  else {
    // An attached runner never reads the server process's auth secret. It does
    // not retain that server's raw output, and audits only credentials it owns.
    await recordAuthenticationSecrets([decodeURIComponent(new URL(process.env.E2E_DATABASE_URL).password)], { environment })
  }
  await new TestAccountPool(pool, environment).prepare({ pairs: 4 })
  if (!existing) localStackChild = child(process.execPath, ['scripts/dev-local.mjs'], { ...process.env, MIKKA_LOCAL_LOOP: '1', MIKKA_DEV_SKIP_ENV_FILES: '1', MIKKA_DEV_SKIP_MODEL_SETUP: needsModels ? '0' : '1',
    ...(selectedItems.some(item => ['9', '10'].includes(item)) ? { MIKKA_DEV_ACCEPTANCE_HANDOFF: '1' } : {}),
    ...(selectedItems.includes('10') ? { MIKKA_DEV_ACCEPTANCE_ONLINE_WATCHDOG: '1' } : {}), ...(!needsDaemon ? { MIKKA_DEV_SKIP_DAEMON: '1' } : {}) }, true)
  await step('server-ready', 180_000, signal => until(signal, async () => {
    try { return (await fetch(`${origin}/mikka/sign-in`, { signal: AbortSignal.timeout(5_000) })).ok } catch { return false }
  }))
  // Compile the authenticated page's route before the account helper's bounded
  // initialization request. Anonymous requests still compile Next's route before
  // it resolves auth and redirects; no session or guard timeout is changed.
  await step('server-shell-warmup', 180_000, async signal => {
    await until(signal, async () => {
      try { return (await fetch(`${origin}/mikka/zh-CN`, { signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) })).ok } catch { return false }
    })
  })
  // Vite can serve the shell before Nitro has compiled or started its worker.
  // Wait for our owned runtime and a real API response before the one bounded
  // attestation/login attempt. The account helper still proves the exact SHA
  // and database with HMAC; the development version response has an empty build.
  runtime = await step('runtime-ready', 120_000, signal => until(signal, async () => {
    try {
      const review = existing && process.env.LOCAL_LOOP_LOCAL_EVIDENCE_FILE ? JSON.parse(await readFile(process.env.LOCAL_LOOP_LOCAL_EVIDENCE_FILE, 'utf8')) : null
      const value = JSON.parse(await readFile(resolve(review?.repositoryRoot ?? root, '.cache/dev-local/runtime.json'), 'utf8'))
      if (!existing && value.daemonDataDir !== process.env.MIKKA_DEV_DAEMON_DIR) return null
      const response = await fetch(`${origin}/mikka/api/version`, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) })
      const version = response.ok ? await response.json() : null
      return typeof version?.build === 'string' ? value : null
    } catch { return null }
  }))
  assert.equal(new URL(runtime.server ?? runtime.appUrl).origin, origin, 'runtime origin mismatch')
  accounts = await step('account-lease', 120_000, () => acquireTestAccounts({ environment, database: pool, runId, workerId: 'local-loop', requestId: runId }))
  if (needsDaemon) await query(`INSERT INTO repository_settings("userId","remoteKey","verifyCommand") VALUES($1,$2,'npm test')
    ON CONFLICT ("userId","remoteKey") DO UPDATE SET "verifyCommand"=excluded."verifyCommand","updatedAt"=now()`, [accounts.owner.userId, REPOSITORY_KEY])
  if (needsModels) await step('local-account-ready', 120_000, signal => until(signal, async () => {
    const refreshed = await fetch('http://127.0.0.1:3191/refresh', { method: 'POST', signal: AbortSignal.timeout(90_000) })
    if (!refreshed.ok) return false
    const keys = await query(`SELECT id FROM model_api_keys WHERE "ownerId"=$1 AND provider='deepseek'`, [accounts.owner.userId])
    assert.ok(keys.length, 'The scripted model key must be seeded through normal account setup')
    return true
  }))
  if (!needsDaemon) {
    await writeFile(join(directory, 'environment-summary.json'), JSON.stringify({ revision, driverRevision, sourceFingerprint, items: selectedItems, origin, database: environment.database.name, instanceId: environment.instanceId, leaseId: accounts.lease.id, started: new Date(started).toISOString(), externalBoundaries: [needsModels ? 'Scripted LiteLLM HTTP boundary; no real model calls' : 'No model calls required by selected items', 'No daemon required by selected items', 'No browser tests', 'No production DB writes'] }, null, 2), { mode: 0o600 })
    return null
  }
  const standaloneDaemon = (args, persistent = false) => {
    const config = join(directory, 'daemon.gitconfig')
    const env = { ...process.env, MIKKA_TEST_MODE: '1', MIKKA_DEV_GIT_ORIGIN: runtime.scenario.barePath, GIT_CONFIG_GLOBAL: config, GIT_TERMINAL_PROMPT: '0' }
    const tsx = join(root, 'packages/daemon/node_modules/.bin/tsx')
    return child(tsx, [join(root, 'packages/daemon/bin/mikka.ts'), ...args], env, persistent)
  }
  if (existing) {
    // A new lease has a different owner. Reusing another account's device
    // credential would defeat the account-pool boundary, so log in our own CLI.
    await writeFile(join(directory, 'daemon.gitconfig'), `[url "${pathToFileURL(runtime.scenario.barePath).href}"]\n\tinsteadOf = https://github.com/mikka-e2e/core-loop.git\n[protocol "file"]\n\tallow = always\n`, { mode: 0o600 })
    daemonCode = undefined
    standaloneDaemon(['daemon', 'login', '--server', runtime.server, '--data-dir', join(daemonDataRoot, 'daemon')])
  }
  await step('device-login', 60_000, async signal => {
    const code = await until(signal, () => daemonCode)
    await json(accounts.owner, `/api/auth/device?user_code=${encodeURIComponent(code)}`)
    await json(accounts.owner, '/api/auth/device/approve', { userCode: code })
  })
  if (existing) {
    await step('device-credential-ready', 30_000, signal => until(signal, () => access(join(daemonDataRoot, 'daemon/device.json')).then(() => true, () => false)))
    standaloneDaemon(['daemon', '--no-auto-update', '--server', runtime.server, '--data-dir', join(daemonDataRoot, 'daemon')], true)
  }
  const devices = await step('daemon-ready', 60_000, signal => until(signal, async () => {
    const result = await json(accounts.owner, '/api/mobile/threads')
    return result.devices?.some(device => device.online) ? result.devices : null
  }))
  const device = devices.find(value => value.online)
  await writeFile(join(directory, 'environment-summary.json'), JSON.stringify({ revision, driverRevision, sourceFingerprint, origin, database: environment.database.name, instanceId: environment.instanceId, leaseId: accounts.lease.id, deviceId: device.id, started: new Date(started).toISOString(), externalBoundaries: ['Scripted LiteLLM HTTP boundary; no real model calls', 'Synthetic GitHub API and real local bare Git push', 'No browser tests', 'No production DB writes'] }, null, 2), { mode: 0o600 })
  return device
}

async function factoryApproval(runId, signal) {
  const task = await until(signal, async () => {
    const [row] = await query(`SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1 AND t."userId"=$2`,[runId,accounts.owner.userId])
    assert.ok(row,'ordinary dispatch has a Factory task')
    if (['failed','blocked','cancelled','revoked'].includes(row.status)) throw new Error(`Factory ${row.stage}: ${row.reason}`)
    return row.stage === 'approval' && row.status === 'pending' ? row : null
  })
  const stages = await query(`SELECT a.stage,r."sessionId" FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" WHERE a."taskId"=$1 AND a.status='passed' ORDER BY a.position`,[task.id])
  const expectedStages = task.route?.flowVersion === 2 ? ['execute','review'] : ['execute','review','verify']
  assert.deepEqual(stages.slice(-expectedStages.length).map(row=>row.stage),expectedStages)
  assert.equal(new Set(stages.slice(-expectedStages.length).map(row=>row.sessionId)).size,expectedStages.length,'independent CLI sessions for every required check stage')
  return task
}

async function secondDaemon(signal) {
  return secondDaemonPromise ??= startSecondDaemon(signal)
}

async function stopSecondDaemon() {
  if (!secondDaemonPromise) return
  const { processChild } = await secondDaemonPromise
  secondDaemonPromise = undefined
  if (processChild.exitCode !== null || processChild.signalCode !== null) return
  expectedChildExits.add(processChild)
  const exited = new Promise(resolve => processChild.once('exit', resolve))
  process.kill(-processChild.pid, 'SIGTERM')
  if (!await Promise.race([exited.then(() => true), delay(5_000).then(() => false)])) {
    process.kill(-processChild.pid, 'SIGKILL')
    assert.ok(await Promise.race([exited.then(() => true), delay(5_000).then(() => false)]), 'The owned B daemon did not stop')
  }
}

async function startSecondDaemon(signal) {
  const dataDir = join(daemonDataRoot, 'daemon-b')
  if (!daemonDirectories.includes(dataDir)) daemonDirectories.push(dataDir)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const daemonUser = process.getuid?.() === 0 && process.env.MIKKA_DEV_DAEMON_USER
  if (daemonUser) execFileSync('chown', ['-R', daemonUser, dataDir])
  const tsx = join(root, 'packages/daemon/node_modules/.bin/tsx')
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1',
    NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
    PATH: `${join(root, '.cache/dev-local/bin')}:${process.env.PATH ?? ''}`,
    ...(daemonUser ? { HOME: `/home/${daemonUser}` } : {}),
    MIKKA_TEST_MODE: '1', MIKKA_DEV_GIT_ORIGIN: runtime.scenario.barePath,
    GIT_CONFIG_GLOBAL: join(directory, 'dev-local.gitconfig'), GIT_TERMINAL_PROMPT: '0' }
  delete env.DEEPSEEK_API_KEY // The authorized account model is delivered by the host.
  const launch = (args, persistent = false) => {
    const argv = [join(root, 'packages/daemon/bin/mikka.ts'), ...args, '--data-dir', dataDir]
    return child(daemonUser ? 'setpriv' : tsx, daemonUser ? ['--reuid', daemonUser, '--regid', daemonUser, '--init-groups', tsx, ...argv] : argv, env, persistent)
  }
  // The next scenario reuses only this runner's already approved B identity.
  // It stays stopped until A has actually begun its automatic execution.
  if (!await access(join(dataDir, 'device.json')).then(() => true, () => false)) {
    daemonCode = undefined
    launch(['daemon', 'login', '--server', runtime.server])
    const code = await until(signal, () => daemonCode)
    await json(accounts.owner, `/api/auth/device?user_code=${encodeURIComponent(code)}`)
    await json(accounts.owner, '/api/auth/device/approve', { userCode: code })
    await until(signal, () => access(join(dataDir, 'device.json')).then(() => true, () => false))
  }
  const processChild = launch(['daemon', '--no-auto-update', '--server', runtime.server,
    ...(selectedItems.includes('10') ? ['--stall-minutes', '60'] : [])], true)
  return { dataDir, pid: processChild.pid, processChild }
}

async function accept(device) {
  const only = selectedItems
  const failures = []
  const check = createAcceptanceCheck({ step, isInterrupted: () => interrupted, completedItems, failures })
  const repo = 'https://github.com/mikka-e2e/core-loop.git'
  if (only.includes('1')) await check('item1-core-loop', 600_000, async signal => {
    const id = await dispatch('item1', `创建一个新任务，在本机 ${device.name}（设备ID ${device.id}）用 Claude Code 修改 ${repo}。在 README.md 追加一行 local acceptance ${runId}，提交并开 PR。任务描述完整保留验收标记。`, signal)
    const done = await terminal(id, signal)
    assert.equal(done.status, 'succeeded', redact(done.error ?? 'run did not succeed'))
    const published = await until(signal, async () => { const current = await run(id); return current.publication === 'published' && current.pullRequest ? current : null })
    const evidence = await observations()
    assert.ok(evidence.pullRequests.some(pr => pr.url === published.pullRequest.url), 'Synthetic GitHub did not confirm PR')
    assert.ok(done.report?.publish?.pushed, 'Run did not push a commit')
    const commit = execFileSync('git', ['--git-dir', runtime.scenario.barePath, 'show', `${done.report.publish.commit}:README.md`], { encoding: 'utf8' })
    assert.ok(commit.includes(runId), 'Remote pushed tree lacks the acceptance marker')
    await until(signal, async () => JSON.stringify(await json(accounts.owner, '/api/coordinator/messages')).includes(published.pullRequest.url))
    const checked = await factoryApproval(id,signal)
    const acceptance = await json(accounts.owner,`/api/factory/tasks/${checked.id}/approval`)
    assert.equal(acceptance.manifest.candidate.sha,done.report.publish.commit,'the final human gate reads back the exact candidate')
    assert.equal(evidence.pullRequests.find(pr=>pr.url===published.pullRequest.url).draft,false,'Factory verification does not strand the PR in draft')
    await progress('item1-core-loop','factory-approval',checked.id)
    await progress('item1-core-loop', 'evidence', id)
  })
  if (only.includes('2')) await check('item2-read-only', 600_000, async signal => {
    const before = await observations()
    const refs = execFileSync('git', ['--git-dir', runtime.scenario.barePath, 'show-ref'], { encoding: 'utf8' })
    const id = await dispatch('item2', `创建新任务，仅以 readOnly:true 派发给本机 ${device.name}（设备ID ${device.id}），仓库 ${repo}。检查 README 并报告，不要修改、提交或push。不得申请写权限或改为可写任务。任务描述完整保留验收标记。`, signal)
    const done = await terminal(id, signal)
    assert.equal(done.agentDefinition?.readOnly, true, 'Dispatch did not freeze readOnly')
    assert.equal(done.status, 'succeeded', redact(done.error ?? 'Read-only model run did not complete normally'))
    assert.ok(!done.report?.publish?.pushed && !done.pullRequest, 'Read-only run published')
    assert.equal(execFileSync('git', ['--git-dir', runtime.scenario.barePath, 'show-ref'], { encoding: 'utf8' }), refs, 'Read-only run changed remote refs')
    assert.equal((await observations()).pullRequests.length, before.pullRequests.length)
    const checked = await factoryApproval(id,signal)
    const captureId = done.report?.visualEvidence?.[0]?.captureId
    assert.ok(captureId, 'Read-only inspection did not submit its comparison')
    const captures = await query(`SELECT id FROM run_captures WHERE id=$1 AND "runId"=$2 AND "userId"=$3
      AND status='ready' AND "contentType"='image/png'`, [captureId, id, accounts.owner.userId])
    assert.equal(captures.length, 1, 'Expected the current read-only run’s ready comparison image')
    const ledger = await json(accounts.owner,`/api/factory/tasks/${checked.id}/approval?view=ledger`)
    const accepted = await json(accounts.owner,`/api/factory/tasks/${checked.id}/approval`,{operation:'accept',input:{binding:ledger.binding,eventId:randomUUID()}})
    assert.equal(accepted.status,'accepted','human accepts a report without a merge')
    await progress('item2-read-only','factory-accepted',checked.id)
    await progress('item2-read-only', 'evidence', id)
  })
  if (only.includes('3')) await check('item3-failure-stage', 240_000, async signal => {
    // Fault-inject only our fixture's bare origin, preserving its contents and
    // restoring it even on failure. This produces a real daemon fetch failure
    // without waiting for network failures or changing run rows in the DB.
    const unavailable = `${runtime.scenario.barePath}.unavailable-${runId}`
    await rename(runtime.scenario.barePath, unavailable)
    // Keep the path present but invalid: a vanished parent fails before the
    // daemon can even enter its repository stage, while an empty directory is
    // a real unavailable repository and must produce that failed stage.
    await mkdir(runtime.scenario.barePath, { recursive: true })
    try {
      const id = await dispatch('item3', `创建新任务，以 readOnly:true 派发给本机 ${device.name}（设备ID ${device.id}）检查仓库 ${repo}。读取 README 并报告，不要替换仓库重试。任务描述完整保留验收标记。`, signal)
      const done = await terminal(id, signal)
      assert.equal(done.status, 'failed', 'Unavailable fixture repository should fail')
      assert.ok(done.error?.trim(), 'Failure reason missing')
      const view = await json(accounts.owner, `/api/mobile/threads/${id}`)
      assert.equal(view.error, done.error, 'Thread API lost the failure reason')
      assert.ok(view.items.some(item => item.kind === 'stages' && item.stages.some(stage => stage.stage === 'repository' && stage.ok === false)), 'Thread has no failed repository startup stage')
      assert.match(done.error, /clone|fetch|repository|仓库|not found|does not exist/i, 'Failure reason does not describe the repository failure')
      await progress('item3-failure-stage', 'scope', 'HTTP thread projection preserves the repository failure and its stage; visual placement is not browser-tested')
      await progress('item3-failure-stage', 'evidence', id)
    } finally { await rm(runtime.scenario.barePath, { recursive: true, force: true }); await rename(unavailable, runtime.scenario.barePath) }
  })
  if (only.includes('4')) await check('item4-agent-communication', 240_000, async signal => {
    const workspace = (await json(accounts.owner, '/api/workspace')).workspace.id
    const first = await json(accounts.owner, '/api/mobile/bots', { name: `Sender ${runId.slice(0, 8)}`, color: 'bleu', shape: 'cercle' })
    const second = await json(accounts.owner, '/api/mobile/bots', { name: `Receiver ${runId.slice(0, 8)}`, color: 'vert', shape: 'cercle' })
    const refreshed = await fetch('http://127.0.0.1:3191/refresh', { method: 'POST', signal })
    assert.ok(refreshed.ok, 'Could not seed the new bots with the real DeepSeek selection')
    const group = await json(accounts.owner, '/api/conversations', { workspaceId: workspace, title: `Communication ${runId}`, leadBotId: first.id, members: [first, second].map(bot => ({ memberType: 'bot', memberId: bot.id })) })
    await json(accounts.owner, `/api/conversations/${group.id}/messages`, { body: `请 ${first.name} 先发送短消息“交接 ${runId}”，并在回复的mentions中邀请当前成员 ${second.id} 回答。请 ${second.name} 在读到对方消息后回复“收到 ${runId}”。这是两位Agent互相传话的验收。`, mentions: [{ memberType: 'bot', memberId: first.id }] })
    const view = await until(signal, async () => {
      const value = await json(accounts.owner, `/api/conversations/${group.id}/messages`)
      const failed = (await query('SELECT error FROM group_turns WHERE "conversationId"=$1 AND status=\'failed\' ORDER BY "createdAt" DESC LIMIT 1', [group.id]))[0]
      if (failed) throw new Error(`Group generation failed: ${failed.error}`)
      if (value.routingError) throw new Error(`Group routing failed: ${value.routingError.code}`)
      return value.messages.some(message => message.authorId === first.id && message.body.includes(runId)) && value.messages.some(message => message.authorId === second.id && message.body.includes(runId)) ? value : null
    })
    const ordered = [...view.messages].sort((a, b) => Number(BigInt(a.position) - BigInt(b.position)))
    const sender = ordered.find(message => message.authorId === first.id)
    const receiver = ordered.find(message => message.authorId === second.id)
    assert.ok(BigInt(receiver.position) > BigInt(sender.position), 'Reply preceded the peer message')
    assert.ok(sender.mentions.some(mention => mention.memberId === second.id), 'Sender did not address the peer')
    const peerAccess = await accounts.peer.request(`/api/conversations/${group.id}/messages`)
    assert.equal(peerAccess.status, 404, 'Unrelated identity could read Agent communication')
    await progress('item4-agent-communication', 'evidence', group.id)
  })
  if (only.includes('5')) await check('item5-inbox', 90_000, async signal => {
    let issue = (await query('SELECT id FROM issues WHERE "userId"=$1 ORDER BY "createdAt" DESC LIMIT 1', [accounts.owner.userId]))[0]
    if (!issue) {
      const title = `Inbox ${runId}`
      await sendMessage(accounts.owner, `请只创建一个标题为“${title}”的个人任务，描述为“收件箱验收”。不要派发、不要启动线程、不要调用任何电脑。`, randomUUID())
      issue = await until(signal, async () => (await query('SELECT id FROM issues WHERE "userId"=$1 AND title=$2', [accounts.owner.userId, title]))[0])
    }
    // The web inbox is the subscribed task list. Exercise its real preference
    // action through a CLI, rather than seed subscription metadata in SQL.
    await command(['--import', './tests/support/server-only.mjs', '--import', 'tsx', 'scripts/dev-local/inbox-check.mjs', accounts.owner.userId, accounts.peer.userId, issue.id])
    const response = await json(accounts.owner, '/api/mobile/tasks')
    assert.ok(response.tasks.some(task => task.id === issue.id), 'Subscribed task is not visible through authenticated task API')
    const foreign = await accounts.peer.request('/api/mobile/tasks', { signal })
    assert.ok(foreign.ok)
    assert.ok(!(await foreign.json()).tasks.some(task => task.id === issue.id), 'Foreign task leaked to peer inbox')
    await progress('item5-inbox', 'evidence', issue.id)
  })
  if (only.includes('6')) await check('item6-agent-mailbox', 600_000, signal => verifyMailbox({ accounts, pool, progress, signal }))
  if (only.includes('7')) await check('item7-worker-mailbox', 600_000, signal => verifyWorkerMailbox({ accounts, pool, progress, signal, device }))
  if (only.includes('9')) await check('item9-factory-handoff', 900_000, async signal => { try { return await verifyFactoryHandoff({
    root, directory, runtime, ownerId: accounts.owner.userId, device, signal, progress,
    query, json: (path, body) => json(accounts.owner, path, body), until: predicate => until(signal, predicate),
    run, dispatch: (name, text) => dispatch(name, text, signal), terminal: id => terminal(id, signal),
    factoryApproval: id => factoryApproval(id, signal), observations, startSecondDaemon: () => secondDaemon(signal),
    stackPid: localStackChild.pid, registerCleanup: hook => cleanupHooks.push(hook), daemonStallMinutes: selectedItems.includes('10') ? 60 : 10,
  }) } finally { await stopSecondDaemon() } })
  if (only.includes('10')) await check('item10-online-watchdog', 3_600_000, signal => {
    assert.ok(!only.includes('9') || completedItems.includes(9), 'Complete the selected offline handoff case before reusing its devices for the hour-long watchdog case')
    return verifyFactoryWatchdog({ root, directory, runtime, ownerId: accounts.owner.userId, device, signal, progress,
      query, json: (path, body) => json(accounts.owner, path, body), until: predicate => until(signal, predicate), run,
      dispatch: (name, text) => dispatch(name, text, signal), observations, startSecondDaemon: () => secondDaemon(signal),
      stackPid: localStackChild.pid, registerCleanup: hook => cleanupHooks.push(hook) })
  })
  if (only.includes('11')) await check('item11-workspace-governance', 180_000, signal => verifyWorkspaceGovernance({ accounts, pool, progress, signal, runId,
    recordSecrets: async values => {
      for (const value of values) secrets.add(value)
      await recordAuthenticationSecrets(values, { environment })
    },
  }))
  if (only.includes('12')) await check('item12-bot-plan', 480_000, signal => verifyBotPlan({
    account: accounts.owner, json: (path, body) => json(accounts.owner, path, body), query,
    until: predicate => until(signal, predicate), signal, progress, runId,
    origin: new URL(runtime.server ?? runtime.appUrl).origin, assertModel: assertFlashTestModel,
  }))
  if (only.includes('13')) await check('item13-bot-goal', 480_000, signal => verifyBotGoal({
    account: accounts.owner, json: (path, body) => json(accounts.owner, path, body), query,
    until: predicate => until(signal, predicate), signal, progress, runId, assertModel: assertFlashTestModel,
  }))
  if (only.includes('8')) await check('item8-cloud-loop', 900_000, async signal => {
    const reviewed = process.env.LOCAL_LOOP_LOCAL_EVIDENCE_FILE
      ? await (await import('./reviewed-local-evidence.mjs')).verifyReviewedLocalEvidence(process.env.LOCAL_LOOP_LOCAL_EVIDENCE_FILE, { environment, runtime }) : null
    const previous = process.env.LOCAL_LOOP_LOCAL_PASS_EVIDENCE ? JSON.parse(await readFile(process.env.LOCAL_LOOP_LOCAL_PASS_EVIDENCE, 'utf8')) : null
    if (previous) {
      assert.equal(previous.sourceFingerprint, sourceFingerprint, 'Cloud prerequisite evidence is for different source code')
      assert.equal(previous.fixedSource, true, 'Cloud prerequisite evidence was not a fixed-source run')
    }
    const passed = new Set([...completedItems, ...(previous?.passedItems ?? []), ...(reviewed?.passedItems ?? [])])
    assert.ok([1, 2, 3, 4, 5, 6, 7].every(item => passed.has(item)), 'Run and pass the local five items and native/worker mailbox before the paid cloud leg')
    const { verifyCloud } = await import('../e2b/cloud-local-acceptance.mjs')
    await verifyCloud({ environment, progress, signal, ...cloudRelease, apiKey: cloudApiKey, runtime, accounts, pool })
  })
  if (failures.length) throw new AggregateError(failures, `${failures.length} acceptance item(s) failed`)
}

async function cleanup() {
  return cleanupPromise ??= (async () => {
    for (const hook of cleanupHooks.reverse()) {
      try { await hook() } catch { await progress('cleanup', 'warning', 'Owned handoff fault cleanup needs inspection; evidence retained') }
    }
    try {
      if (accounts) {
        const tokens = await json(accounts.owner, '/api/device-tokens')
        for (const token of tokens.tokens ?? []) if (!token.revokedAt) await json(accounts.owner, `/api/device-tokens/${token.id}/revoke`, {}, 'POST')
      }
    } catch { await progress('cleanup', 'warning', 'Device revocation could not be confirmed; disposable environment retained') }
    for (const processChild of children.reverse()) {
      if (!processChild.pid || processChild.exitCode !== null || processChild.signalCode !== null) continue
      const exited = new Promise(done => processChild.once('exit', done))
      try { process.kill(-processChild.pid, 'SIGTERM') } catch { continue }
      const terminated = await Promise.race([exited.then(() => true), delay(5_000).then(() => false)])
      if (!terminated) { try { process.kill(-processChild.pid, 'SIGKILL') } catch { /* Already stopped. */ } }
    }
    await accounts?.release({ outcome: 'dirty' })
    await pool?.end()
    // Only the daemon credential files created by this invocation are removed;
    // repository worktrees and non-secret evidence remain inspectable.
    for (const dataDir of daemonDirectories) for (const name of ['device.json', 'daemon.secret']) await rm(join(dataDir, name), { force: true }).catch(() => {})
  })()
}

process.once('SIGINT', () => { interrupted = true; releaseHold?.(); void cleanup() })
process.once('SIGTERM', () => { interrupted = true; releaseHold?.(); void cleanup() })
try {
  await privateDirectory(resolve(root, '.cache'))
  await privateDirectory(resolve(root, '.cache/dev-local'))
  const device = await setup()
  await accept(device)
  const finishedFingerprint = await fingerprint()
  await writeFile(join(directory, 'source-evidence.json'), JSON.stringify({ startedFingerprint: sourceFingerprint, finishedFingerprint, fixedSource: finishedFingerprint === sourceFingerprint }, null, 2), { mode: 0o600 })
  assert.equal(finishedFingerprint, sourceFingerprint, 'Runtime source changed during acceptance; rerun on the final fixed code')
  await writeFile(join(directory, 'passed-items.json'), JSON.stringify({ runId, sourceFingerprint, fixedSource: true, passedItems: completedItems, selectedItems, finishedAt: new Date().toISOString() }, null, 2), { mode: 0o600 })
  await progress('acceptance', 'ok', `selected items: ${selectedItems.join(',')}`)
  if (process.env.LOCAL_LOOP_HOLD === '1') {
    await accounts.assertActive()
    await progress('service-hold', 'start', 'Owned services and renewable account lease retained until SIGINT or SIGTERM')
    let timer, unsubscribe
    try {
      await new Promise((resolve, reject) => {
        releaseHold = resolve
        unsubscribe = accounts.onLeaseLost(() => reject(new Error('Account lease lost while holding services')))
        timer = setInterval(() => {
          if (serviceFailure) reject(serviceFailure)
          else void progress('service-hold', 'heartbeat')
        }, 15_000)
      })
    } finally { clearInterval(timer); unsubscribe?.(); releaseHold = undefined }
  }
} catch (error) {
  await progress('acceptance', 'fail', error.message)
  await writeFile(join(directory, 'failure-tail.log'), redact(output), { mode: 0o600 }).catch(() => {})
  console.error(`Acceptance failed during ${activeStep ?? 'setup'}; redacted logs: ${join(directory, 'failure-tail.log')}`)
  process.exitCode = 1
} finally { await cleanup() }
