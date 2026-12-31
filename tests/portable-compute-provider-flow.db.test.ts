import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { Pool } from 'pg'
import { CLIENT_VERSION_HEADER, HOSTED_API_HEADERS } from '@mikka/protocol/version'
import { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION, MODEL_CREDENTIAL_HEADER, PORTABLE_TASK_WORKSPACE_HEADER, PROJECT_ENVIRONMENT_HEADER, REPO_ORIGIN_HEADER, RUN_CREDENTIALS_HEADER, RUN_INPUT_CONTEXT_HEADER, runAssignmentSchema } from '@mikka/protocol/device'
import { DAEMON_VERSION } from '@mikka/daemon/paths'
import { orderMigrations } from '../scripts/migration-order.mjs'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { assignTaskEnvironment, seedRunProjectResources } from './helpers/run-project-resources'
import { useTestUsageContract } from './support/usage-meter'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'
import { seedBoundBot, seedIssue, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { startPortableComputeProviders } from './support/portable-compute-providers.mjs'

const databaseUrl = process.env.E2E_DATABASE_URL
if (databaseUrl) assert.ok(disposableDatabase(), 'Provider test requires loopback disposable PostgreSQL')
else if (process.env.REQUIRE_DB === '1') assert.fail('Provider test requires PostgreSQL 17')

const repositoryKey = 'v2/github.com/mikka-fixtures/provider-choice'
const remoteUrl = 'https://github.com/mikka-fixtures/provider-choice.git'
const creditsModel = 'openai/gpt-5.5'
type Provider = 'cloudflare' | 'e2b'
const sizes = { e2b: 'medium', cloudflare: 'standard-3' } as const
const variant = (provider?: Provider) => {
  process.env.MIKKA_FLAG_OVERRIDES = provider ? JSON.stringify({ 'mikka-task-provider': provider }) : '{}'
}

test('cloud task continuations restore the same workspace and retain the platform that admitted the task', { skip: !databaseUrl, timeout: 240_000 }, async t => {
  useTestUsageContract(t)
  const target = new URL(databaseUrl!)
  const admin = new Pool({ connectionString: target.href })
  const name = 'provider_choice_' + randomUUID().replaceAll('-', '') + '_e2e'
  await createTestDatabase(admin, name, 'template0')
  target.pathname = '/' + name
  const pool = new Pool({ connectionString: target.href, max: 12, connectionTimeoutMillis: 5_000 })
  const scratch = await mkdtemp(join(tmpdir(), 'mikka-provider-choice-'))
  const previousEnv = { ...process.env }
  let appPool: Pool | undefined
  let workspacePool: Pool | undefined
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key]
    Object.assign(process.env, previousEnv)
    await dropTestDatabase(admin, name, pool, appPool, workspacePool)
    await admin.end()
    await rm(scratch, { recursive: true, force: true })
  })
  await pool.query('SELECT 1')
  assert.equal(Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10_000), 17)
  const directory = new URL('../drizzle/', import.meta.url)
  for (const file of orderMigrations((await readdir(directory)).filter(name => name.endsWith('.sql'))))
    await pool.query(await readFile(new URL(file, directory), 'utf8'))

  const source = join(scratch, 'authorized-repository')
  await mkdir(source)
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { stdio: 'pipe' })
  git('init', '--initial-branch=main')
  await writeFile(join(source, 'tracked.txt'), 'baseline\n')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Authorized source')
  const workerSha = 'a'.repeat(40)
  const templates = Object.fromEntries(['codex', 'claude', 'desktop'].map(kind => [kind,
    { templateId: kind + '-fixture', models: [], baseTemplate: kind, preinstalled: true }]))
  const templateReceipt = JSON.stringify({ version: 1, workerSha, templates,
    machineVariants: [
      { kind: 'desktop', size: 'medium', templateId: templates.desktop.templateId, cpuCount: 2, memoryMB: 8192 },
      ...(['codex', 'claude'] as const).flatMap(kind => [
        { kind, size: 'small', templateId: `${kind}-small-fixture`, cpuCount: 1, memoryMB: 4096 },
        { kind, size: 'medium', templateId: templates[kind].templateId, cpuCount: 2, memoryMB: 8192 },
        { kind, size: 'large', templateId: `${kind}-large-fixture`, cpuCount: 4, memoryMB: 16384 },
        { kind, size: 'ultra', templateId: `${kind}-ultra-fixture`, cpuCount: 8, memoryMB: 32768 },
      ]),
    ] })
  type Guest = ReturnType<typeof import('./support/portable-compute-guest.mjs').portableComputeGuest>
  const registrationDirs = new WeakMap<Guest, string>()
  const startRegistration = (guest: Guest) => {
    // Keep the daemon's Unix socket below the platform path limit.
    const dataDir = join(scratch, 'reg-' + randomUUID().slice(0, 8))
    registrationDirs.set(guest, dataDir)
    return guest.daemon(['tests/support/portable-compute-register.mts'], {
      MIKKA_TEST_REGISTER_URL: applicationOrigin + '/mikka',
      MIKKA_TEST_DATA_DIR: dataDir,
      HOME: guest.local('/home/fixture'),
    })
  }
  const options = {
    root: scratch,
    e2bRegisteredMessage: 'mikka-worker-registered',
    workerSha,
    async registerE2B(guest: Guest, _runId: string, bytes: Uint8Array) {
      const worker = startRegistration(guest)
      const input = worker.stdin.getWriter()
      await input.write(bytes)
      await input.close()
      const [stdout, stderr, result] = await Promise.all([text(worker.stdout), text(worker.stderr), worker.wait()])
      if (process.env.MIKKA_PORTABLE_FIXTURE_DEBUG) console.error('E2B registration stdout', stdout, 'stderr', stderr)
      assert.equal(result.exitCode, 0, stderr)
      assert.ok(stdout.split('\n').includes('mikka-task-worker-registered'))
    },
    spawnCloudflare: startRegistration,
  }
  const services = await startPortableComputeProviders(t, options)
  Object.assign(process.env, {
    ...services.env, NODE_ENV: 'test', MIKKA_EDITION: 'cloud', MIKKA_BASE_PATH: '/mikka', CI: 'true', MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
    E2B_CODEX_TEMPLATE: templates.codex.templateId, E2B_CLAUDE_TEMPLATE: templates.claude.templateId,
    E2B_BYO_COMPUTER_TEMPLATE: templates.desktop.templateId, E2B_TEAM_ID: 'fixture-team', MIKKA_CLOUD_WORKER_SHA: workerSha,
    MIKKA_CLOUD_TEMPLATE_MODELS: templateReceipt, MIKKA_THREAD_SNAPSHOTS: '0', MIKKA_CLOUD_WORKER_URL: 'https://fixture-worker.example.invalid',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'), BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIKKA_CLOUDFLARE_TASKS_DISABLED: '0', HTTPS_PROXY: '', https_proxy: '',
    MIKKA_LITELLM_URL: 'http://127.0.0.1:1', MIKKA_LITELLM_MASTER_KEY: 'fixture-gateway-key',
  })
  appPool = (await import('../lib/db')).pool
  workspacePool = (await import('../lib/workspace-db')).workspacePool
  const { serve } = await import('srvx/node')
  const { H3 } = await import('h3')
  let application: typeof import('../apps/api/src/index').default
  let gateway: InstanceType<typeof H3>
  const route = (request: Request) => /^\/mikka\/v1\/(?:live\/|devices\/[^/]+\/(?:socket|push|status)$)/.test(new URL(request.url).pathname)
    ? gateway.fetch(request) : application.fetch(request)
  const listener = serve({ manual: true, silent: true, gracefulShutdown: false, trustProxy: 'loopback', fetch: route }).node
  assert.ok(listener)
  const server = createServer(listener.handler)
  const require = createRequire(import.meta.url)
  const nitroRequire = createRequire(require.resolve('nitro/package.json'))
  const { default: adapter } = await import(pathToFileURL(nitroRequire.resolve('crossws/adapters/node')).href)
  const { NodeRequest } = await import(pathToFileURL(nitroRequire.resolve('srvx/node')).href)
  const websocket = adapter({ resolve: async (request: Request) => {
    const response = await route(request) as Response & { crossws?: unknown }
    return response.crossws ?? (request as unknown as Record<symbol, unknown>)[Symbol.for('crossws.hooks')] ?? {}
  } })
  server.on('upgrade', (request, socket, head) => {
    websocket.handleUpgrade(request, socket, head, new NodeRequest({ req: request, upgrade: { socket, head } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const applicationOrigin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  process.env.BETTER_AUTH_URL = applicationOrigin
  process.env.AUTH_TRUSTED_ORIGINS = applicationOrigin
  application = (await import('../apps/api/src/index')).default
  gateway = new H3().all('/**', (await import('../apps/api/routes/builtin-gateway')).createGatewayHandler())
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())) })

  const { queueFactoryCloudRun } = await import('../lib/factory/queue-cloud')
  const { startThreadMachine } = await import('../lib/run-leases')
  const { applyDeviceSessionReport } = await import('../lib/device-session')
  const { verifyGatewayToken } = await import('../lib/model-gateway/token')
  const { readEnvironmentSnapshot } = await import('../lib/project-resources/environment-snapshots')
  const { ensureThreadMachine, parkThreadMachine } = await import('../lib/cloud-computer/thread-machines')
  const sourceAt = (issueId: string) => pool.query(`SELECT "archiveId","sourceRunId",size,sha256,"headSha"
    FROM task_workspace_archives WHERE "issueId"=$1
    UNION ALL SELECT id AS "archiveId","headRunId" AS "sourceRunId",size,sha256,"headSha"
    FROM task_workspace_archive_objects WHERE "headIssueId"=$1 AND "headThreadId" IS NOT NULL AND "deletedAt" IS NULL`, [issueId])
  const row = async (runId: string) => (await pool.query(`SELECT r."agentDefinition", r.status,m.* FROM agent_runs r
    JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [runId])).rows[0]
  const ownerId = await seedUser(pool, 'provider-choice')
  const { id: workspaceId } = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const deviceId = randomUUID(), deviceRepoId = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'Parent cloud fixture','cloud')`, [deviceId, ownerId])
  await pool.query(`INSERT INTO device_repos (id,"userId","deviceId","repoPath","remoteUrl","baseBranch") VALUES ($1,$2,$3,$4,$5,'main')`,
    [deviceRepoId, ownerId, deviceId, repositoryKey, remoteUrl])
  await pool.query(`INSERT INTO cloud_machines("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady")
    VALUES($1,$2,$3,'synthetic-parent',$4,'running',true)`, [workspaceId, ownerId, randomUUID(), deviceId])
  let nextDisplay = 1
  const runtimeBot = async (environmentId?: string) => {
    const botId = await seedBoundBot(pool, workspaceId, ownerId, { environmentId, workspacePool })
    const agentId = randomUUID()
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",name,harness) VALUES ($1,$2,$3,$4,'codex')`, [agentId, ownerId, deviceId, `Provider fixture ${nextDisplay}`])
    await pool.query(`INSERT INTO bot_desktops("botId","workspaceId","ownerId",display) VALUES($1,$2,$3,$4)`, [botId, workspaceId, ownerId, nextDisplay++])
    await pool.query(`INSERT INTO bot_cloud_runtimes("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES($1,$2,$3,'codex',$4,$5)`,
      [botId, workspaceId, ownerId, agentId, deviceRepoId])
    return { botId, agentId }
  }
  const baseBot = await runtimeBot()
  await pool.query(`INSERT INTO workspace_credit_grants (id,"workspaceId",points,bucket,reason,"externalId") VALUES ($1,$2,500,'purchased','test',$3)`,
    [randomUUID(), workspaceId, randomUUID()])
  const actor = { userId: ownerId, workspaceId }
  // This is the low-level credits queue. Model, Agent and payer enter it
  // already bound. Continuations always supply their own previous Run.
  const enqueue = async (issueId: string, requestId = randomUUID(), readOnly = false, runtime = baseBot,
    threadRunId?: string, refreshTaskEnvironment?: true) => {
    const sourceEventId = requestId
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
      VALUES($1,$2,$3,$4,'user_message',$5,'{"text":"Restore the project files.","taskDestination":{"kind":"cloud","provider":"cloudflare"}}',now()) ON CONFLICT (id) DO NOTHING`,
    [sourceEventId, ownerId, runtime.botId, issueId, 'fixture:' + sourceEventId])
    return (await queueFactoryCloudRun(pool, actor, { botId: runtime.botId, issueId, agentId: runtime.agentId, deviceRepoId, sourceEventId, idempotencyKey: requestId,
      title: 'Portable checkout fixture', body: '', model: creditsModel, readOnly, threadRunId, refreshTaskEnvironment })).runId
  }
  const claim = async (machine: { sandboxId: string; deviceId: string; runId: string }, provider: Provider, { socketId = randomUUID(), expectRestore = true } = {}) => {
    const dataDir = registrationDirs.get(services.guest(provider, machine.sandboxId))
    assert.ok(dataDir)
    const { credential } = JSON.parse(await readFile(join(dataDir, 'device.json'), 'utf8'))
    assert.equal(typeof credential, 'string')
    // The registration subprocess exits after bootstrap. Open the session at
    // the same application boundary used by the gateway before claiming.
    assert.deepEqual(await applyDeviceSessionReport(machine.deviceId, {
      state: 'connected', at: new Date().toISOString(), socketId,
    }), { applied: true })
    const url = applicationOrigin + '/mikka/v1/devices/' + machine.deviceId + '/runs/' + machine.runId + '/claim'
    const headers = {
      ...HOSTED_API_HEADERS,
      [CLIENT_VERSION_HEADER]: DAEMON_VERSION,
      [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION),
      [MODEL_CREDENTIAL_HEADER]: '1',
      [RUN_CREDENTIALS_HEADER]: '1',
      [RUN_INPUT_CONTEXT_HEADER]: '1',
      'x-forwarded-proto': 'https',
      [PROJECT_ENVIRONMENT_HEADER]: '1',
      [REPO_ORIGIN_HEADER]: '1',
      authorization: 'Bearer ' + credential,
    }
    if (expectRestore) {
      const refused = await fetch(url, { method: 'POST', headers })
      assert.equal(refused.status, 409, 'archive-capable daemon required')
      assert.equal((await row(machine.runId)).status, 'queued')
    }
    const accepted = await fetch(url, { method: 'POST', headers: { ...headers, [PORTABLE_TASK_WORKSPACE_HEADER]: '1' } })
    assert.equal(accepted.status, 200, accepted.ok ? undefined : await accepted.text())
    const assignment = runAssignmentSchema.parse(await accepted.json())
    assert.ok(assignment.modelCredential?.kind === 'provider')
    assert.equal(assignment.modelCredential.protocol, 'openai')
    assert.equal(assignment.modelCredential.baseUrl, applicationOrigin.replace('http:', 'https:') + '/mikka/api/model-gateway/openai/v1')
    const grant = await verifyGatewayToken(pool, assignment.modelCredential.key)
    assert.ok(grant)
    assert.deepEqual(grant.source, { kind: 'credits' })
    assert.equal(grant.runId, machine.runId)
    assert.equal(grant.ownerId, ownerId)
    assert.equal(grant.harness, 'codex')
    assert.equal(grant.workspaceId, workspaceId)
    assert.equal(grant.model, creditsModel)
    return assignment
  }
  const daemon = async (machine: { sandboxId: string; runId: string }, provider: Provider, operation: 'write'|'verify', receipt: unknown) => {
    const guest = services.guest(provider, machine.sandboxId)
    const remote = guest.daemon(['tests/support/portable-compute-daemon.mts', guest.local(guest.dataDirectory), source, machine.runId, operation])
    const writer = remote.stdin.getWriter()
    await writer.write(Buffer.from(JSON.stringify(receipt)))
    await writer.close()
    const [, error, result] = await Promise.all([text(remote.stdout), text(remote.stderr), remote.wait()])
    assert.equal(result.exitCode, 0, error)
  }
  const expectedCompute = (provider: Provider, size: string = sizes[provider]) =>
    provider === 'e2b' ? { provider, size, requireVerifiedHardware: true } : { provider, size }
  await t.test('Mikka Cloud blocks Free workspaces from cloud machines and enforces Pro/Enterprise geometry limits by default', async () => {
    const { ensureCloudMachine } = await import('../lib/computer/provision')
    const { saveEnvironment } = await import('../lib/project-resources/store')
    const freeIssue = await seedIssue(pool, ownerId, workspaceId)
    for (const provider of ['e2b', 'cloudflare'] as const) {
      variant(provider)
      await assert.rejects(enqueue(freeIssue), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })
    }
    await assert.rejects(ensureCloudMachine(pool, actor), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })

    // Paid Personal workspaces unlock cloud machines during their active paid period while
    // keeping Personal seat/concurrency governance intact, and block again once expired.
    const personalWorkspaceId = randomUUID()
    const personalActor = { userId: ownerId, workspaceId: personalWorkspaceId }
    await workspacePool.query(`INSERT INTO mikka_workspaces (id,"userId",name,kind) VALUES ($1,$2,'Personal cloud fixture','personal')`, [personalWorkspaceId, ownerId])
    await workspacePool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,'personal-cloud@example.invalid','admin','active')`, [personalWorkspaceId, ownerId])
    const { acquireHostedQuota } = await import('../lib/governance/hosted-quota')
    const { taskMachinePlanLimit } = await import('../lib/cloud-computer/task-provider-admission')
    assert.equal(await taskMachinePlanLimit(personalWorkspaceId), null)
    await assert.rejects(ensureCloudMachine(pool, personalActor), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })

    const future = new Date(Date.now() + 3_600_000)
    await workspacePool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source,"billingPlan","billingExpiresAt","billingRevision") VALUES ($1,'free','cloud','pro',$2,1)`, [personalWorkspaceId, future])
    const paidPersonalLease = await acquireHostedQuota(personalWorkspaceId)
    try {
      assert.equal(paidPersonalLease.plan, 'free', 'Personal governance plan/concurrency rules stay unchanged')
      assert.equal(paidPersonalLease.limit, 8)
      assert.equal(paidPersonalLease.cloudMachinePlan, 'pro', 'active paid Personal billing unlocks Pro cloud machines')
    } finally { await paidPersonalLease.close() }
    assert.deepEqual(await taskMachinePlanLimit(personalWorkspaceId), { vcpu: 4, ramGib: 16 })
    let personalCreated = 0
    const fakeSandbox = { sandboxId: 'personal-pro-box' } as Awaited<ReturnType<NonNullable<Parameters<typeof ensureCloudMachine>[2]>['createComputer']>>
    const provisioned = await ensureCloudMachine(pool, personalActor, {
      createComputer: async () => { personalCreated++; return fakeSandbox },
      connectComputer: async () => fakeSandbox,
      installComputerRuntime: async () => {},
    })
    assert.equal(personalCreated, 1)
    assert.equal(provisioned?.sandboxId, 'personal-pro-box')

    await workspacePool.query(`UPDATE mikka_workspace_entitlements SET "billingExpiresAt"=$2 WHERE "workspaceId"=$1`, [personalWorkspaceId, new Date(Date.now() - 60_000)])
    assert.equal(await taskMachinePlanLimit(personalWorkspaceId), null)
    await assert.rejects(ensureCloudMachine(pool, personalActor), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })

    // Pro ($20) unlocks cloud machines up to Large (4 vCPU / 16 GiB) and clamps Ultra down to Large.
    await workspacePool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [workspaceId])
    const env = await saveEnvironment(ownerId, {
      workspaceId, name: 'Ultra request',
      configuration: { runtime: 'cloud', harness: 'codex', e2bMachineSize: 'ultra' },
    })
    const sizeBot = await runtimeBot(env.id)
    const proIssue = await seedIssue(pool, ownerId, workspaceId)
    await assignTaskEnvironment(pool, ownerId, workspaceId, [proIssue], env.id)
    variant('e2b')
    const proRun = await enqueue(proIssue, undefined, false, sizeBot)
    assert.deepEqual((await row(proRun)).agentDefinition.taskCompute, expectedCompute('e2b', 'large'))

    // Enterprise unlocks Ultra (8 vCPU / 32 GiB).
    await workspacePool.query(`UPDATE mikka_workspace_entitlements SET plan='enterprise' WHERE "workspaceId"=$1`, [workspaceId])
    const entIssue = await seedIssue(pool, ownerId, workspaceId)
    await assignTaskEnvironment(pool, ownerId, workspaceId, [entIssue], env.id)
    const entRun = await enqueue(entIssue, undefined, false, sizeBot)
    assert.deepEqual((await row(entRun)).agentDefinition.taskCompute, expectedCompute('e2b', 'ultra'))

    // Return the workspace to Pro for the recovery scenarios below.
    await workspacePool.query(`UPDATE mikka_workspace_entitlements SET plan='pro' WHERE "workspaceId"=$1`, [workspaceId])
  })
  await t.test('an unset flag keeps the legacy explicit Cloudflare placement', async () => {
    variant()
    const id = await enqueue(await seedIssue(pool, ownerId, workspaceId))
    assert.equal((await row(id)).snapshotId, 'cloudflare-task-v1')
  })
  await t.test('an explicit resize waits for review expiry and restores to a new sandbox on the same platform', async () => {
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const { environment } = await seedRunProjectResources(pool, { ownerId, workspaceId, issueId, repositoryKey, runtime: 'cloud', harness: 'codex' })
    assert.ok(environment)
    const bot = await runtimeBot(environment.id)
    await assignTaskEnvironment(pool, ownerId, workspaceId, [issueId], environment.id)
    variant('cloudflare')
    const first = await enqueue(issueId, undefined, false, bot)
    await ensureThreadMachine(pool, actor, first)
    const { authorizeBlueprintWorker } = await import('../lib/factory/blueprint-authority')
    const sourceAssignment = await authorizeBlueprintWorker(pool, { ...actor, runId: first })
    assert.ok(sourceAssignment)
    const sourceMachine = await row(first)
    await daemon(sourceMachine, 'cloudflare', 'write', null)
    await pool.query(`UPDATE agent_runs SET status='succeeded',report='{"safePoint":{"session":"exited"}}',"startedAt"=now(),"finishedAt"=now() WHERE id=$1`, [first])
    assert.equal((await sourceAt(issueId)).rowCount, 0)

    variant('e2b')
    const { saveEnvironment } = await import('../lib/project-resources/store')
    await saveEnvironment(ownerId, { workspaceId, id: environment.id, revision: environment.revision, name: 'Resized cloud worker', defaultMachineSize: 'standard-2',
      configuration: { runtime: 'cloud', harness: 'codex', repositoryKeys: [repositoryKey],
        variables: { RESOURCE_FIXTURE: 'original' }, setup: { command: 'node --version', copyFiles: [], approved: true } },
      repositories: [{ key: repositoryKey, clone: 'start', baseBranch: 'main', primary: true }] })
    const next = await enqueue(issueId, undefined, false, bot, first, true)
    assert.deepEqual((await row(next)).agentDefinition.taskCompute, expectedCompute('cloudflare', 'standard-2'))
    const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
    const review = randomUUID()
    const expiresAt = new Date(Date.now() + 60_000)
    await pool.query(`INSERT INTO coding_review_sessions (id,kind,name,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId","bindingId","sandboxId","machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt",provider,"repositoryKey","reviewOperationId")
      VALUES ($1,'terminal','',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'session',$13,$14,'cloudflare',$15,$16)`,
    [review, issueId, first, ownerId, workspaceId, sourceMachine.deviceId, sourceMachine.repoId, randomUUID(), 'a'.repeat(64),
      sourceMachine.sandboxId, sourceMachine.epoch, sourceMachine.operationId, randomUUID(), expiresAt, repositoryKey, randomUUID()])
    assert.deepEqual(await handoffFactoryCloudStage(pool, actor, first, next), { retryAt: expiresAt.getTime() })
    assert.equal((await row(next)).status, 'queued')
    assert.equal((await sourceAt(issueId)).rowCount, 0)
    await pool.query(`UPDATE coding_review_sessions SET "createdAt"=clock_timestamp()-interval '1 minute',"expiresAt"=clock_timestamp() WHERE id=$1`, [review])
    assert.equal(await handoffFactoryCloudStage(pool, actor, first, next), true)
    const pointer = (await sourceAt(issueId)).rows[0]
    assert.equal(pointer.sourceRunId, first)
    const restored = await row(next)
    assert.equal(restored.state, 'running')
    assert.notEqual(restored.sandboxId, sourceMachine.sandboxId)
    assert.deepEqual(services.boots.at(-1), { provider: 'cloudflare', runId: next })
    assert.deepEqual(restored.lifecycle.portableWorkspaceRestore, { size: Number(pointer.size), sha256: pointer.sha256, headSha: pointer.headSha })
    const { openOwnedCloudflareTaskMachine } = await import('../lib/eve/cloudflare-task-bridge')
    const requests = services.cloudflare.length
    await assert.rejects(openOwnedCloudflareTaskMachine(pool, actor, next, undefined, undefined, sourceAssignment), /lease changed/)
    assert.equal(services.cloudflare.length, requests, 'an old stage cannot open the next assignment')
  })
  for (const [from, rollout] of [['e2b', 'cloudflare'], ['cloudflare', 'e2b']] as const) {
    await t.test(from + ' restore stays on the same provider after a rollout to ' + rollout, async () => {
      const issueId = await seedIssue(pool, ownerId, workspaceId)
      const resources = await seedRunProjectResources(pool, { ownerId, workspaceId, issueId, repositoryKey, runtime: 'cloud', harness: 'codex' })
      assert.ok(resources.environment)
      const environmentId = resources.environment.id
      const bot = await runtimeBot(environmentId)
      const preparation = (provider: Provider) => readEnvironmentSnapshot(ownerId, { workspaceId, environmentId, templateKind: 'codex', provider })
      await assignTaskEnvironment(pool, ownerId, workspaceId, [issueId], environmentId)
      variant(from)
      const requestId = randomUUID()
      const first = await enqueue(issueId, requestId, false, bot)
      assert.deepEqual((await row(first)).agentDefinition.taskCompute, expectedCompute(from))
      variant(rollout)
      assert.equal(await enqueue(issueId, requestId, false, bot), first)
      assert.deepEqual((await row(first)).agentDefinition.taskCompute, expectedCompute(from))
      await ensureThreadMachine(pool, actor, first)
      const original = await row(first)
      assert.equal(original.state, 'running')
      const init = (await preparation(from)).snapshot
      assert.ok(init)
      assert.equal(init.state, 'building')
      assert.deepEqual(original.agentDefinition.taskCompute, expectedCompute(from))
      assert.deepEqual(services.boots.at(-1), { provider: from, runId: first })
      await daemon(original, from, 'write', null)
      await pool.query(`UPDATE agent_runs SET status='succeeded',report='{"safePoint":{"session":"exited"}}',"startedAt"=now(),"finishedAt"=now() WHERE id=$1`, [first])
      await parkThreadMachine(pool, actor, first)
      const pointer = (await sourceAt(issueId)).rows[0]
      assert.equal(pointer.sourceRunId, first)
      assert.ok(Number(pointer.size) > 0)
      assert.match(pointer.sha256, /^[a-f0-9]{64}$/)
      assert.deepEqual((await row(first)).agentDefinition.taskCompute, expectedCompute(from))

      // A new sandbox is required because the first one was retired.
      const { threadMachineAction } = await import('../lib/cloud-computer/thread-machines')
      await threadMachineAction(pool, actor, first, 'end')
      const denied = await enqueue(issueId, undefined, false, bot, first)
      assert.equal((await row(denied)).agentDefinition.taskCompute.provider, from)
      const unrelatedCalls = rollout === 'e2b' ? services.e2b.e2b.requests.length : services.cloudflare.length
      if (from === 'cloudflare') services.fail.cloudflare = true
      else services.refuseE2B(429)
      assert.deepEqual(await startThreadMachine(actor, denied, false), { state: 'unavailable', reason: 'provider_unavailable', provider: from })
      assert.equal((await row(denied)).status, 'failed')
      assert.equal((await preparation(rollout)).snapshot, null)
      services.fail.cloudflare = false
      services.refuseE2B(null)
      assert.equal(rollout === 'e2b' ? services.e2b.e2b.requests.length : services.cloudflare.length, unrelatedCalls)
      assert.deepEqual((await sourceAt(issueId)).rows[0], pointer)

      const readOnly = from === 'cloudflare'
      const next = await enqueue(issueId, randomUUID(), readOnly, bot, denied)
      assert.deepEqual((await row(next)).agentDefinition.taskCompute, expectedCompute(from))
      await ensureThreadMachine(pool, actor, next)
      const restored = await row(next)
      assert.equal(restored.state, 'running')
      assert.notEqual(restored.sandboxId, original.sandboxId)
      const { snapshot } = await preparation(from)
      assert.ok(snapshot)
      assert.equal(snapshot.state, 'building')
      // Only the original builder owns the unexpired snapshot lease.
      assert.equal(snapshot.id, init.id)
      assert.equal((await pool.query('SELECT "buildRunId" FROM environment_snapshots WHERE id=$1', [snapshot.id])).rows[0].buildRunId, first)
      assert.deepEqual(services.boots.at(-1), { provider: from, runId: next })
      const assignment = await claim(restored, from)
      assert.equal(assignment.prompt, 'Restore the project files.')
      assert.ok(assignment.inputContext?.some(block => block.kind === 'instructions'), 'the daemon receives separate Factory instructions')
      if (readOnly) {
        assert.equal(assignment.policy?.readOnly, true)
        assert.equal((await row(next)).lifecycle.portableWorkspaceCapture, undefined)
      }
      const { portableTaskWorkspace: receipt } = assignment
      assert.deepEqual(receipt, { size: Number(pointer.size), sha256: pointer.sha256, headSha: pointer.headSha })
      assert.deepEqual(restored.agentDefinition.projectExecution.environment, original.agentDefinition.projectExecution.environment)
      await daemon(restored, from, 'verify', receipt)
    })
  }
  await t.test('writable continuations retain archive custody on Cloudflare and E2B', async t => {
    process.env.MIKKA_FACTORY_LIFECYCLE_ENABLED = '1'
    process.env.MIKKA_BYOS_ENABLED = '1'
    process.env.MIKKA_CLOUD_COMPUTER_TASKS = '1'
    process.env.MIKKA_FACTORY_ROUTING_ENABLED = '1'
    t.mock.module('workflow/api', { namedExports: { start: async () => ({ runId: 'test-workflow' }) } })
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const { dispatchComputerTask } = await import('../workflows/coordinator/steps')
    // A direct owner continuation supplies an authenticated source event.
    // A late raw steer cannot start a new Worker after the prior one exited.
    const recordOwnerFactoryContinuation = async (runId: string, text: string) => {
      const { rows: [source] } = await pool.query(`SELECT t."botId",t."issueId" FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
        JOIN agent_runs r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
        WHERE r.id=$1 AND t."userId"=$2`, [runId, ownerId])
      if (!source) return undefined
      const id = randomUUID()
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,tier,"deliveredAt")
        VALUES($1,$2,$3,$4,'user_message',$5,$6,'background',now()) ON CONFLICT DO NOTHING`, [id, ownerId, source.botId, source.issueId,
        `thread-continuation:${id}`, JSON.stringify({ text, source: 'thread_continuation', previousRunId: runId, postedToChat: true })])
      return id
    }
    const resume = async (botId: string, issueId: string, prev: string, note: string) => {
      const sourceEventId = await recordOwnerFactoryContinuation(prev, note)
      assert.ok(sourceEventId)
      const result = await dispatchComputerTask(ownerId, {
        botId, issueId, harness: 'codex', model: creditsModel, repo: remoteUrl, note, sourceEventId, threadRunId: prev,
      }, 'owner-continue:' + sourceEventId)
      assert.ok('runId' in result && result.runId && !('error' in result), JSON.stringify(result))
      const {rows:[run]} = await pool.query('SELECT "continuesRunId" FROM agent_runs WHERE id=$1', [result.runId])
      assert.equal(run.continuesRunId, prev)
      return result
    }
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const { environment } = await seedRunProjectResources(pool, {
      ownerId, workspaceId, issueId, repositoryKey, runtime: 'cloud', harness: 'codex',
    })
    assert.ok(environment)
    const bot = await runtimeBot(environment.id)
    await assignTaskEnvironment(pool, ownerId, workspaceId, [issueId], environment.id)
    variant('cloudflare')
    const first = await dispatchComputerTask(ownerId, {
      botId: bot.botId, issueId, harness: 'codex', model: creditsModel, repo: remoteUrl, note: 'Write the original edit',
    }, 'ordinary-owner-cloud:' + randomUUID())
    assert.ok('runId' in first && first.runId && !('error' in first), JSON.stringify(first))
    const originalRunId = first.runId
    const originalThread = (await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [originalRunId])).rows[0]?.thread_id
    assert.ok(originalThread)
    const nativeExit = (runId: string) => pool.query(`UPDATE agent_runs SET status='succeeded',report='{"safePoint":{"session":"exited"}}',
      "startedAt"=now(),"finishedAt"=now(),"leaseExpiresAt"=NULL WHERE id=$1`, [runId])
    const parkArchive = async (runId: string) => {
      await nativeExit(runId)
      await parkThreadMachine(pool, actor, runId)
      const archive = (await sourceAt(issueId)).rows.find(candidate => candidate.sourceRunId === runId)
      assert.ok(archive)
      return archive
    }
    const saveArchive = async (runId: string, file: string) => {
      const machine = await row(runId)
      assert.equal(machine.agentDefinition.readOnly === true, false)
      await daemon(machine, 'cloudflare', 'write', machine.lifecycle.portableWorkspaceRestore ?? null)
      const guest = services.guest('cloudflare', machine.sandboxId)
      await guest.write(`${guest.dataDirectory}/worktrees/${runId}/${file}`, Buffer.from(file + '\n'))
      return parkArchive(runId)
    }
    const originalArchive = await saveArchive(originalRunId, 'only-original.txt')
    assert.deepEqual((await sourceAt(issueId)).rows, [originalArchive])
    await assert.rejects(sendThreadMessage(ownerId, originalRunId, 'Late steer', 'user', randomUUID()), { code: 'threadReplaced' })
    const continued = await resume(bot.botId, issueId, originalRunId, 'Continue my original edit')
    assert.equal((await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [continued.runId])).rows[0]?.thread_id, originalThread)
    const resumed = await row(continued.runId)
    assert.equal(resumed.state, 'running')
    assert.deepEqual(services.boots.at(-1), { provider: 'cloudflare', runId: continued.runId })
    assert.deepEqual(resumed.lifecycle.portableWorkspaceRestore,
      { size: Number(originalArchive.size), sha256: originalArchive.sha256, headSha: originalArchive.headSha })
    await daemon(resumed, 'cloudflare', 'verify', resumed.lifecycle.portableWorkspaceRestore)
    const fresh = services.guest('cloudflare', resumed.sandboxId)
    const restoredPath = `${fresh.dataDirectory}/worktrees/${continued.runId}`
    assert.equal((await fresh.read(restoredPath + '/only-original.txt')).toString(), 'only-original.txt\n')
    await fresh.write(restoredPath + '/only-later.txt', Buffer.from('later A content\n'))
    const laterArchive = await parkArchive(continued.runId)
    assert.notEqual(laterArchive.sha256, originalArchive.sha256)
    assert.equal((await sourceAt(issueId)).rows.some(candidate => candidate.sourceRunId === originalRunId), false)
    assert.deepEqual((await sourceAt(issueId)).rows, [laterArchive])

    // Cover a genuine E2B handoff before the first attempt parks. Its
    // abandoned writing marker is not an in-progress archive.
    variant('e2b')
    const e2bIssue = await seedIssue(pool, ownerId, workspaceId)
    const e2bEnvironment = (await seedRunProjectResources(pool, {
      ownerId, workspaceId, issueId: e2bIssue, repositoryKey, runtime: 'cloud', harness: 'codex',
    })).environment
    assert.ok(e2bEnvironment)
    const e2bBot = await runtimeBot(e2bEnvironment.id)
    await assignTaskEnvironment(pool, ownerId, workspaceId, [e2bIssue], e2bEnvironment.id)
    const admitted = await dispatchComputerTask(ownerId, {
      botId: e2bBot.botId, issueId: e2bIssue, harness: 'codex', model: creditsModel, repo: remoteUrl, note: 'Write on E2B',
    }, 'ordinary-owner-e2b:' + randomUUID())
    assert.ok('runId' in admitted && admitted.runId && !('error' in admitted), JSON.stringify(admitted))
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const completeE2B = async (machine: { runId: string; deviceId: string }, socketId: string) => {
      const at = new Date().toISOString()
      assert.deepEqual(await applyDeviceSessionReport(machine.deviceId, { state: 'disconnected', socketId, at }), { applied: true })
      assert.ok(await persistRunCompletion(ownerId, machine.runId, {
        stopReason: 'turn_ended',
        report: { ...emptyRunReport('E2B worker exited'), safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: at } },
      }, machine.deviceId))
    }
    const firstE2B = await row(admitted.runId)
    const firstSocket = randomUUID()
    await claim(firstE2B, 'e2b', { socketId: firstSocket, expectRestore: false })
    assert.equal((await row(admitted.runId)).lifecycle.portableWorkspaceCapture, 'writing')
    await completeE2B(firstE2B, firstSocket)
    const successor = await resume(e2bBot.botId, e2bIssue, admitted.runId, 'Continue on the same E2B machine')
    const handedOff = await row(admitted.runId), successorMachine = await row(successor.runId)
    assert.equal(successorMachine.sandboxId, firstE2B.sandboxId)
    assert.deepEqual([handedOff.state, handedOff.sandboxId, handedOff.lifecycle.phase, handedOff.lifecycle.portableWorkspaceCapture],
      ['ended', null, 'transferred', 'writing'])
    const successorSocket = randomUUID()
    await claim(successorMachine, 'e2b', { socketId: successorSocket, expectRestore: false })
    await daemon(successorMachine, 'e2b', 'write', null)
    await completeE2B(successorMachine, successorSocket)
    await parkThreadMachine(pool, actor, successor.runId)
    const [successorArchive] = (await sourceAt(e2bIssue)).rows
    assert.equal(successorArchive?.sourceRunId, successor.runId)
    assert.equal((await sourceAt(e2bIssue)).rowCount, 1)
    assert.deepEqual((await sourceAt(e2bIssue)).rows, [successorArchive])
  })
})
