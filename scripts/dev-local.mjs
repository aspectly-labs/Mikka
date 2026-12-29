// pnpm dev:local runs the product against loopback HTTP fakes by default.
import { spawn, execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { stripInheritedObjectStorage } from './dev-local/object-storage-env.mjs'
import { devLocalDatabaseEnv } from './dev-local/guard.mjs'
import { startLocalCron } from './dev-local/cron.mjs'
import { localSecretsKey } from './dev-local/secrets-key.mjs'
import { startLocalSetup } from './dev-local/setup.mjs'
import { stopOwnedServices, waitForApiReady } from './dev-local/shutdown.mjs'
import { prepareLocalHarnesses } from './dev-local/prepare-harnesses.mjs'
import { localServiceRoutes, LOCAL_CRON_SECRET, LOCAL_GITHUB_ACCOUNT_ID, LOCAL_LITELLM_KEY, LOCAL_LITELLM_URL, LOCAL_RESEND_KEY } from './dev-local/services.mjs'
import { startMvpServices } from '../tests/mvp/services.mjs'
import { MVP_SERVICES, REPOSITORY } from '../tests/mvp/isolated-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
if (process.env.MIKKA_DEV_SKIP_ENV_FILES !== '1') {
  for (const file of ['.env.development.local', '.env.local']) if (existsSync(join(root, file))) process.loadEnvFile(join(root, file))
}
const databaseEnv = devLocalDatabaseEnv(process.env)

const port = Number(process.env.MIKKA_DEV_PORT ?? 3000)
const server = `http://localhost:${port}/mikka`
const dataDir = resolve(process.env.MIKKA_DEV_DAEMON_DIR ?? join(root, '.cache/dev-local/daemon'))
if (process.platform === 'linux' && Buffer.byteLength(join(dataDir, 'local-computer.sock')) >= 108) {
  throw new Error('MIKKA_DEV_DAEMON_DIR is too long for the local daemon Unix socket; use a shorter owned directory')
}
const daemonUser = process.getuid?.() === 0 ? process.env.MIKKA_DEV_DAEMON_USER : undefined
const children = []
const closers = []
// Keep local API/fixture traffic on loopback, preserving inherited exclusions.
const childEnv = {
  ...stripInheritedObjectStorage(process.env), ...databaseEnv,
  MIKKA_DEV_SKIP_ENV_FILES: '1', NODE_USE_ENV_PROXY: '1',
  NO_PROXY: [process.env.NO_PROXY, process.env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(','),
}
const log = message => console.log(`dev:local ${message}`)
let stopping = false
const stop = (exitCode = 0) => {
  if (stopping) return
  stopping = true
  void stopOwnedServices(children, closers).finally(() => process.exit(typeof exitCode === 'number' ? exitCode : 0))
}
process.on('SIGINT', stop); process.on('SIGTERM', stop)
const failed = error => { log(`local stack failed (${error?.code ?? error?.name ?? 'unknown error'}); stopping owned services`); stop(1) }
process.on('uncaughtException', failed); process.on('unhandledRejection', failed)
const watch = (child, name) => {
  children.push(child)
  child.once('error', () => { if (!stopping) { log(`${name} could not start`); stop(1) } })
  child.once('exit', (code, signal) => { if (!stopping) { log(`${name} exited (${signal ?? code}); stopping local services`); stop(code || 1) } })
  return child
}
const fixtures = await startMvpServices(3191, localServiceRoutes({ log, origin: MVP_SERVICES }))
closers.push(() => fixtures.close())
const scenario = await (await fetch(`${MVP_SERVICES}/scenario`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ marker: `mvp-${randomUUID()}`, title: 'dev:local', githubAccountId: LOCAL_GITHUB_ACCOUNT_ID, harness: 'any' }),
})).json()
// Root containers run the daemon as another user (bubblewrap); it must reach the origin.
if (daemonUser) execFileSync('chown', ['-R', daemonUser, dirname(dirname(scenario.barePath))])
log(`fake GitHub on ${MVP_SERVICES}; repository ${REPOSITORY} → ${scenario.barePath} (branch ${scenario.baseBranch})`)

const cronSecret = process.env.CRON_SECRET || LOCAL_CRON_SECRET
// The API and explicit fixture setup share the local sealing key.
const secretsKey = process.env.WORKSPACE_SECRETS_KEY || localSecretsKey(join(root, '.cache/dev-local'))
for (const key of ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AI_GATEWAY_API_KEY']) {
  delete process.env[key]
  delete childEnv[key]
}
childEnv.MIKKA_LITELLM_URL = LOCAL_LITELLM_URL
childEnv.MIKKA_LITELLM_MASTER_KEY = LOCAL_LITELLM_KEY
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const preload = pathToFileURL(join(root, 'scripts/dev-local/preload.mjs')).href
const apiProcess = watch(spawn(process.execPath, ['apps/api/scripts/dev.mjs', '--port', String(port)], {
  cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: { ...childEnv, NODE_ENV: 'development', NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${preload}`.trim(),
    RESEND_API_KEY: LOCAL_RESEND_KEY,
    CRON_SECRET: cronSecret,
    // dev:local already runs the production-shaped quarter-hour worker below;
    // enabling the in-process built-in gateway must not duplicate that cron.
    MIKKA_EXTERNAL_CRON: '1',
    // Saving a workspace's own model key needs it (lib/secrets/crypto.ts).
    WORKSPACE_SECRETS_KEY: secretsKey,
    GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() },
}), 'Vite + API')
// Only the owned API child can announce its compiled worker and successful
// public /api/version response. A Vite HTML shell can be available much earlier.
const apiReady = waitForApiReady(apiProcess, new URL(server).origin, AbortSignal.timeout(120_000))
mkdirSync(dataDir, { recursive: true, mode: 0o700 })
if (daemonUser) execFileSync('chown', [daemonUser, dataDir])
// Download only through the existing official pins and integrity validator.
// This setup overlaps server compilation and finishes before device readiness.
const harnessPreparation = process.env.MIKKA_DEV_SKIP_DAEMON === '1' ? Promise.resolve() : prepareLocalHarnesses({
  root, dataDir, daemonUser, env: childEnv, onChild: child => children.push(child), log,
})
void harnessPreparation.catch(failed)

await apiReady
const setup = await startLocalSetup({ ...childEnv, NODE_ENV: 'development', WORKSPACE_SECRETS_KEY: secretsKey })
if (setup) closers.push(setup.close)
// Compile the daemon's dynamic handlers before its short live-policy probes.
// Unauthenticated synthetic IDs cannot mutate application state.
const warmId = '00000000-0000-4000-8000-000000000000'
await Promise.all([
  [`/v1/runs/${warmId}/tool-approval`, 'POST'], [`/v1/runs/${warmId}/policy-snapshot`, 'GET'],
  [`/v1/devices/${warmId}/heartbeat`, 'POST'], [`/v1/devices/${warmId}/commands`, 'GET'],
  [`/v1/devices/${warmId}/runs/${warmId}/claim`, 'POST'], ['/api/agents/eve/v1/session', 'POST'], ['/api/mcp', 'POST'],
  [`/v1/runs/${warmId}/events`, 'POST'], [`/v1/runs/${warmId}/checkpoint`, 'POST'], [`/v1/runs/${warmId}/complete`, 'POST'],
  [`/v1/devices/${warmId}/repos`, 'GET'], [`/v1/devices/${warmId}/runs?state=queued`, 'GET'], [`/v1/devices/${warmId}/fs/requests`, 'GET'],
  ['/api/runs/github-token', 'POST'],
].map(async ([path, method]) => {
  await fetch(`${server}${path}`, { method, signal: AbortSignal.timeout(120_000) }).then(response => response.arrayBuffer())
}))
await harnessPreparation
// The production scheduled Worker's schedule (cloudflare/suggestions-cron) against this server.
const stopCron = startLocalCron({ appUrl: server, secret: cronSecret, log: line => console.log(`dev:local ${line}`) })
closers.push(stopCron)
mkdirSync(join(root, '.cache/dev-local'), { recursive: true })
writeFileSync(join(root, '.cache/dev-local/runtime.json'), JSON.stringify({ version: 1, server, origin: new URL(server).origin, services: MVP_SERVICES, scenario, daemonDataDir: dataDir, setupSocket: setup?.socketPath }, null, 2))
// Only the daemon's git sees this rewrite: the GitHub-shaped repository clones and pushes the local
// origin. A config file, because a run's GitHub delivery sets its own GIT_CONFIG_COUNT entries.
const gitConfig = join(dirname(dataDir), 'dev-local.gitconfig')
mkdirSync(dirname(gitConfig), { recursive: true })
writeFileSync(gitConfig, `[url "${pathToFileURL(scenario.barePath).href}"]\n\tinsteadOf = ${REPOSITORY}\n[protocol "file"]\n\tallow = always\n`)
chmodSync(gitConfig, 0o644) // readable by MIKKA_DEV_DAEMON_USER whatever the umask
const tsx = join(root, 'packages/daemon/node_modules/.bin/tsx')
// Installed outside all agent-writable run/worktree paths.
// The fixed shim only serves this disposable repository on the loopback fake.
const fixtureBin = join(root, '.cache/dev-local/bin')
mkdirSync(fixtureBin, { recursive: true, mode: 0o755 })
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
writeFileSync(join(fixtureBin, 'gh'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(root, 'scripts/dev-local/gh.mjs'))} "$@"\n`, { mode: 0o755 })
chmodSync(join(fixtureBin, 'gh'), 0o755)
// Only the opt-in, owned local handoff acceptance may suspend this group.
// Ordinary development keeps its existing lifecycle and failure monitoring.
const isolateDaemon = process.env.MIKKA_DEV_ACCEPTANCE_HANDOFF === '1'
const onlineWatchdogAcceptance = process.env.MIKKA_DEV_ACCEPTANCE_ONLINE_WATCHDOG === '1'
const daemon = (args, isolated = false) => spawn(daemonUser ? 'setpriv' : tsx,
  daemonUser ? ['--reuid', daemonUser, '--regid', daemonUser, '--init-groups', tsx, ...args] : args, {
    cwd: join(root, 'packages/daemon'), stdio: 'inherit', detached: isolated,
    env: { ...childEnv, PATH: `${fixtureBin}:${childEnv.PATH ?? ''}`, ...(daemonUser ? { HOME: `/home/${daemonUser}` } : {}),
      // File origins are allowed only in local test-account mode (daemonTestMode).
      MIKKA_TEST_MODE: '1', MIKKA_DEV_GIT_ORIGIN: scenario.barePath, GIT_CONFIG_GLOBAL: gitConfig, GIT_TERMINAL_PROMPT: '0' },
  })
if (process.env.MIKKA_DEV_SKIP_DAEMON !== '1') {
  if (!existsSync(join(dataDir, 'device.json'))) {
    log(`sign up at ${server}, then approve this device with the code below`)
    const login = daemon(['bin/mikka.ts', 'daemon', 'login', '--server', server, '--data-dir', dataDir])
    children.push(login)
    const status = await new Promise(r => login.once('exit', r))
    if (status !== 0) throw new Error(`Local daemon login exited with code ${status}`)
  }
  const runningDaemon = daemon(['bin/mikka.ts', 'daemon', '--no-auto-update', '--server', server, '--data-dir', dataDir,
    ...(onlineWatchdogAcceptance ? ['--stall-minutes', '60'] : [])], isolateDaemon)
  watch(runningDaemon, 'daemon')
  if (isolateDaemon) {
    writeFileSync(join(root, '.cache/dev-local/owned-daemon.json'), JSON.stringify({ version: 1, server, dataDir, pid: runningDaemon.pid, parentPid: process.pid, stallMinutes: onlineWatchdogAcceptance ? 60 : 10 }), { mode: 0o600 })
    closers.push(() => {
      try { process.kill(-runningDaemon.pid, 'SIGCONT'); process.kill(-runningDaemon.pid, 'SIGTERM') } catch { /* Already exited. */ }
    })
  }
}
log(`ready: ${server}`)
if (setup) log('optional fixture setup: node scripts/dev-local/setup.mjs ACCOUNT_ID WORKSPACE_ID')
