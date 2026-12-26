import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { basePath } from '@mikka/protocol/app-paths'
import { DEVICE_SESSION_HEADER, DEVICE_SESSION_VERSION, SOURCE_DAEMON_VERSION } from '@mikka/protocol/device'
import { machineGrant, sameGrant, workspaceName, type MachineGrant } from '@mikka/protocol/task-machine-grant'
import { CLIENT_VERSION_HEADER, HOSTED_API_HEADERS } from '@mikka/protocol/version'
import { newWebSocketRpcSession, RpcTarget } from 'capnweb'
import { Pool } from 'pg'
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

if (dbUrl) assert.ok(disposableDatabase(), 'Sponsored sibling test requires a disposable loopback database')

const origin = 'https://worker.example.invalid'
const fixtureOrigin = origin + basePath
const bridgeToken = 'synthetic-sibling-bridge'
const harnesses = [{ harness: 'codex', installed: true, version: null, subscriptionBroker: true, toolApproval: true, models: ['gpt-5'] }]

type FixtureWebSocketServer = {
  clients: Set<{ terminate(): void }>
  close(): void
  handleUpgrade(request: import('node:http').IncomingMessage, socket: Duplex, head: Buffer, connected: (socket: WebSocket) => void): void
}

async function startProvider(t: TestContext, register: (payload: string, grant: MachineGrant) => Promise<void>) {
  const calls: { path: string; grant: MachineGrant }[] = []
  const operations = new Map<string, {
    grant: MachineGrant
    instanceId: string
    state: 'running' | 'stopped'
    checkpoint: { id: string; sha256: string }
  }>()
  const errors: unknown[] = []
  const loseParkAcknowledgement = new Set<string>()
  const settled = (op: NonNullable<ReturnType<typeof operations.get>>) => ({
    state: op.state, instanceId: op.instanceId, outcome: 'settled',
    stoppedAt: new Date().toISOString(), checkpoint: op.checkpoint,
  })

  // Only the provider's transport/process is synthetic. Reservation, funding,
  // accepted instance, token issuance, and the final registration are real.
  const server = createServer(async (request, response) => {
    const reply = (data: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    }
    try {
      assert.equal(request.headers.authorization, 'Bearer ' + bridgeToken)
      assert.equal(request.method, 'POST')
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const envelope = JSON.parse(Buffer.concat(chunks).toString()) as { grant: Record<string, unknown>; index?: number; rollover?: boolean }
      assert.equal('threadId' in envelope.grant, false, 'the actual Worker grant retains the existing wire format')
      const grant = machineGrant(envelope.grant)
      const path = request.url ?? ''
      calls.push({ path, grant })
      if (path === '/v1/open') {
        assert.ok(grant.expiresAt > Date.now())
        const instanceId = createHash('sha256').update(workspaceName(grant)).digest('hex')
        assert.equal(operations.has(grant.operationId), false)
        assert.equal([...operations.values()].some(op =>
          workspaceName(op.grant) === workspaceName(grant) && op.state === 'running'), false,
        'the deployed Worker does not admit two active grants for one Task/repository')
        operations.set(grant.operationId, {
          grant, instanceId, state: 'running',
          checkpoint: { id: randomUUID(), sha256: createHash('sha256').update(grant.runId).digest('hex') },
        })
        return reply({ state: 'running', instanceId })
      }
      const op = operations.get(grant.operationId)
      assert.ok(op && sameGrant(op.grant, grant), 'the bridge received the exact accepted tuple')
      if (path === '/v1/status') return reply(op.state === 'running' ? { state: 'running', instanceId: op.instanceId } : settled(op))
      assert.equal(grant.expiresAt, 0, 'release and final measurement cannot convey live access')
      if (path === '/v1/compute-meter') {
        assert.equal(op.state, 'stopped')
        assert.equal(envelope.index, 0)
        assert.equal(envelope.rollover, false)
        return reply({ index: 0, provisionedMs: 0, activeVcpuMs: 0, observedAt: Date.now() })
      }
      assert.equal(path, '/v1/park')
      op.state = 'stopped'
      // Provider effect happened; the application never got a stop receipt.
      if (loseParkAcknowledgement.delete(grant.operationId)) return reply({ error: 'Unconfirmed' }, 503)
      return reply(settled(op))
    } catch (error) {
      errors.push(error)
      reply({ error: 'unexpected fixture request' }, 400)
    }
  })
  const { WebSocketServer } = createRequire(import.meta.url)('ws') as {
    WebSocketServer: new (options: { noServer: true }) => FixtureWebSocketServer
  }
  const sockets = new WebSocketServer({ noServer: true })
  class Session extends RpcTarget {
    spawn(input: unknown, options: { stdin?: boolean }) {
      const grant = machineGrant(input)
      const op = operations.get(grant.operationId)
      assert.ok(op?.state === 'running' && sameGrant(op.grant, grant) && options.stdin)
      let output!: ReadableStreamDefaultController<Uint8Array>
      const stdout = new ReadableStream<Uint8Array>({ start(controller) { output = controller } })
      const completed = Promise.withResolvers<{ exitCode: number }>()
      const chunks: Uint8Array[] = []
      class Handle extends RpcTarget {
        wait() { return completed.promise }
        kill() { completed.resolve({ exitCode: 1 }) }
      }
      return {
        pid: 1, stdout,
        stderr: new ReadableStream<Uint8Array>({ start(controller) { controller.close() } }),
        stdin: new WritableStream<Uint8Array>({
          write(chunk) { chunks.push(chunk) },
          async close() {
            try {
              await register(Buffer.concat(chunks).toString(), grant)
              output.enqueue(new TextEncoder().encode('mikka-task-worker-registered\n'))
              output.close()
              completed.resolve({ exitCode: 0 })
            } catch (error) {
              errors.push(error)
              completed.resolve({ exitCode: 1 })
              output.error(error)
              throw error
            }
          },
        }),
        handle: new Handle(),
      }
    }
  }
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/v1/process' || request.headers.authorization !== 'Bearer ' + bridgeToken) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, connection => newWebSocketRpcSession(connection, new Session()))
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const previous = getGlobalDispatcher()
  const dispatcher = new Agent({
    connect(options, callback) {
      if (options.hostname !== 'task-machine.internal') {
        const error = new Error('Unexpected external request in sponsored fixture')
        errors.push(error)
        callback(error, null)
        return
      }
      const socket = createConnection({ host: '127.0.0.1', port })
      const fail = (error: Error) => callback(error, null)
      socket.once('error', fail).once('connect', () => {
        socket.off('error', fail)
        callback(null, socket)
      })
    },
  })
  setGlobalDispatcher(dispatcher)
  t.after(async () => {
    setGlobalDispatcher(previous)
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await dispatcher.destroy()
  })
  return { calls, operations, errors, loseParkAcknowledgement }
}

// Timeout includes the complete PostgreSQL migration chain and two normal worker registration handshakes.
test('owner End and durable retry preserve a same-Task Work Thread in another repository scope', { skip: !dbUrl, timeout: 150_000 }, async t => {
  const target = new URL(dbUrl!)
  const admin = new Pool({ connectionString: target.href, max: 1 })
  const name = 'sponsored_siblings_' + randomUUID().replaceAll('-', '') + '_e2e'
  await createTestDatabase(admin, name, 'template0')
  target.pathname = '/' + name
  const pool = new Pool({ connectionString: target.href, max: 8, connectionTimeoutMillis: 5000 })
  const overrides = {
    DATABASE_URL: target.href, MIKKA_DATABASE_URL: target.href, MIKKA_EDITION: 'cloud',
    MIKKA_CLOUDFLARE_TASKS_DISABLED: '0', MIKKA_TASK_MACHINE_BRIDGE_TOKEN: bridgeToken,
    MIKKA_CLOUD_WORKER_URL: fixtureOrigin, MIKKA_THREAD_SNAPSHOTS: '0',
    MIKKA_APP_ORIGIN: origin, MIKKA_BASE_PATH: basePath, BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    // The ordinary post-commit jobs may still check configuration, but this
    // fixture has no configured model gateway or Workflow transport.
    NODE_ENV: 'test', VERCEL: '', WORKFLOW_TARGET_WORLD: '', MIKKA_LITELLM_URL: '',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
  }
  const before = new Map(Object.keys(overrides).map(key => [key, process.env[key]]))
  Object.assign(process.env, overrides)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  t.after(async () => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try { await dropTestDatabase(admin, name, pool, appPool, workspacePool) }
    finally { await admin.end() }
  })
  assert.equal(Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10_000), 17)
  const dir = new URL('../../drizzle/', import.meta.url)
  for (const file of orderMigrations((await readdir(dir)).filter(file => file.endsWith('.sql'))))
    await pool.query(await readFile(new URL(file, dir), 'utf8'))

  appPool = (await import('../db')).pool
  workspacePool = (await import('../workspace-db')).workspacePool
  const { POST: register } = await import('../../app/v1/devices/register/route')
  const { queueCloudRun } = await import('../computer/queue-run')
  const { ensureThreadMachine } = await import('./thread-machines')
  const { createApiHandler } = await import('../../apps/api/src/application')
  const { routes } = await import('../../apps/api/generated/routes')
  const { auth } = await import('../auth')
  const { WORKSPACE_SELECTION_HEADER } = await import('../workspace-selection')
  const { reconcileDueThreadMachines } = await import('./thread-lifecycle-due')
  const { runRecoveryDueSweeps } = await import('../run-recovery-due')
  const mounted = routes.filter(route => route.template === '/api/threads/[runId]/machine')
  const [machineRoute] = mounted
  assert.equal(mounted.length, 1)
  assert.ok(machineRoute?.methods.includes('POST'))
  const app = createApiHandler(mounted)
  const provider = await startProvider(t, async (payload, grant) => {
    const { runId, bootstrap } = JSON.parse(payload) as { runId: string; bootstrap: string }
    const { credential, deviceId, workspaceId, server } = JSON.parse(bootstrap) as {
      credential: string; deviceId: string; workspaceId: string; server: string
    }
    assert.equal(runId, grant.runId)
    assert.equal(workspaceId, grant.workspaceId)
    assert.equal(server, fixtureOrigin)
    const result = await register(new Request(fixtureOrigin + '/v1/devices/register', {
      method: 'POST', headers: {
        ...HOSTED_API_HEADERS, [CLIENT_VERSION_HEADER]: SOURCE_DAEMON_VERSION,
        [DEVICE_SESSION_HEADER]: String(DEVICE_SESSION_VERSION), 'content-type': 'application/json',
        authorization: 'Bearer ' + credential,
      },
      body: JSON.stringify({
        deviceId, workspaceId, name: 'Sponsored fixture worker', platform: 'linux', arch: 'x64',
        daemonVersion: SOURCE_DAEMON_VERSION, protocolVersion: 1, harnesses,
      }),
    }))
    assert.equal(result.status, 200, 'the real device registration accepts the issued credential')
    const registered = await result.json() as { deviceId: string; workspaceId: string }
    assert.deepEqual([registered.deviceId, registered.workspaceId], [deviceId, workspaceId])
  })

  const owner = await seedUser(pool, 'sponsored-siblings')
  const { id: workspaceId } = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const { id: otherWorkspaceId } = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const session = await (await auth.$context).internalAdapter.createSession(owner)
  assert.ok(session?.token)
  const endOrResume = (runId: string, action: 'end' | 'resume', selectedWorkspaceId = workspaceId) =>
    app.fetch(new Request(fixtureOrigin + '/api/threads/' + runId + '/machine', {
      method: 'POST', headers: {
        ...HOSTED_API_HEADERS, [WORKSPACE_SELECTION_HEADER]: selectedWorkspaceId,
        origin, 'content-type': 'application/json', authorization: 'Bearer ' + session.token,
      },
      body: JSON.stringify({ action }),
    }))
  const issueId = await seedIssue(pool, owner, workspaceId)
  const botId = await seedBoundBot(pool, workspaceId, owner, { workspacePool })
  const actor = { userId: owner, workspaceId }
  const deviceId = randomUUID(), agentId = randomUUID(), connection = randomUUID(), binding = randomUUID()
  await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [workspaceId])
  await pool.query(`INSERT INTO workspace_credit_grants (id,"workspaceId",points,bucket,reason,"externalId")
    VALUES ($1,$2,500,'purchased','test',$3)`, [randomUUID(), workspaceId, randomUUID()])
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,harnesses) VALUES ($1,$2,'Parent fixture','cloud',$3)`,
    [deviceId, owner, JSON.stringify(harnesses)])
  await pool.query(`INSERT INTO agents (id,"userId",name,harness,"deviceId") VALUES ($1,$2,'Bot fixture','codex',$3)`, [agentId, owner, deviceId])
  await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady")
    VALUES ($1,$2,$3,'synthetic-parent',$4,'running',true)`, [workspaceId, owner, randomUUID(), deviceId])
  await pool.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [botId, workspaceId, owner])

  const repos = [{ id: randomUUID(), name: 'sibling-a' }, { id: randomUUID(), name: 'sibling-b' }]
  const repoKey = ({ name }: { name: string }) => 'v2/github.com/example/' + name
  for (const repo of repos) await pool.query(`INSERT INTO device_repos (id,"userId","deviceId","repoPath","remoteUrl","baseBranch")
    VALUES ($1,$2,$3,$4,$5,'main')`, [repo.id, owner, deviceId, repoKey(repo), 'https://github.com/example/' + repo.name + '.git'])
  await pool.query(`INSERT INTO bot_cloud_runtimes ("botId","workspaceId","ownerId",harness,"agentId","repoId")
    VALUES ($1,$2,$3,'codex',$4,$5)`, [botId, workspaceId, owner, agentId, repos[0].id])
  await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog")
    VALUES ($1,$2,$3,'codex','connected',1,'synthetic',$4,'synthetic',$5)`,
    [connection, owner, workspaceId, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] })])
  await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,$4,$5,1,'codex_cli','gpt-5')`, [binding, owner, workspaceId, agentId, connection])

  const receipt = async (runId: string) => (await pool.query<{
    threadId: string; operationId: string; repositoryKey: string | null; sandboxId: string | null; state: string
    runStatus: string; phase: string | null; lifecycleAt: Date | null; activeDeviceToken: boolean
  }>(`SELECT t.id AS "threadId",m."operationId",m.lifecycle->>'sponsoredRepositoryKey' AS "repositoryKey",
      m."sandboxId",m.state,r.status AS "runStatus",m.lifecycle->>'phase' AS phase,m."lifecycleAt",
      EXISTS (SELECT 1 FROM device_tokens d WHERE d."boundDeviceId"=m."deviceId"
        AND d."boundWorkspaceId"=m."workspaceId" AND d."userId"=m."ownerId" AND d."revokedAt" IS NULL) AS "activeDeviceToken"
    FROM agent_runs r JOIN threads t ON t.id=r.thread_id
    JOIN thread_machines m ON m."runId"=r.id AND m."workspaceId"=t.workspace_id AND m."ownerId"=t.owner_id AND m."issueId"=t.issue_id
    WHERE r.id=$1 AND t.owner_id=$2 AND t.workspace_id=$3 AND t.issue_id=$4 AND t.kind='work' AND m."botId"=$5
      AND r."userId"=$2 AND r."workspaceId"=$3 AND r."issueId"=$4 AND r."botId"=$5`,
  [runId, owner, workspaceId, issueId, botId])).rows[0]

  const siblings = []
  for (const repo of repos) {
    const event = randomUUID()
    await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
      VALUES ($1,$2,$3,$4,'user_message',$1::uuid::text,'{"taskDestination":{"kind":"cloud","provider":"cloudflare"}}',now())`, [event, owner, botId, issueId])
    const { runId } = await queueCloudRun(pool, actor, {
      botId, issueId, agentId, deviceRepoId: repo.id, sourceEventId: event, idempotencyKey: event,
      title: 'Sponsored sibling', body: '', model: 'gpt-5', subscriptionBindingId: binding, readOnly: true,
    })
    const queued = await receipt(runId)
    assert.ok(queued)
    assert.equal(queued.repositoryKey, null, 'queue-only state is not an accepted sponsorship')
    assert.deepEqual(await ensureThreadMachine(pool, actor, runId), { runId, state: 'running' })
    const admitted = await receipt(runId)
    assert.ok(admitted)
    assert.equal(admitted.repositoryKey, repoKey(repo))
    assert.equal(admitted.state, 'running')
    assert.notEqual(admitted.operationId, queued.operationId, 'provisioning creates the actual accepted operation')
    const op = provider.operations.get(admitted.operationId)
    assert.ok(op)
    assert.equal(admitted.sandboxId, op.instanceId)
    assert.deepEqual([op.grant.ownerId, op.grant.workspaceId, op.grant.taskId, op.grant.runId, op.grant.repositoryKey],
      [owner, workspaceId, issueId, runId, repoKey(repo)])
    siblings.push({ runId, admitted, op })
  }
  const [a, b] = siblings
  assert.ok(a && b)
  assert.notEqual(a.admitted.threadId, b.admitted.threadId)
  assert.notEqual(a.admitted.operationId, b.admitted.operationId)
  assert.notEqual(a.admitted.repositoryKey, b.admitted.repositoryKey)
  assert.notEqual(a.admitted.sandboxId, b.admitted.sandboxId)

  // Establish the ordinary future deadline for both admitted operations using
  // the actual owner. Subsequent recovery must select A, not the untouched B.
  assert.deepEqual(await reconcileDueThreadMachines(appPool), { reconciled: 2, pending: 0 })
  const sibling = await receipt(b.runId)
  assert.ok(sibling?.activeDeviceToken)
  assert.equal((await runRecoveryDueSweeps(appPool, { factoryLifecycle: false })).due.has('taskMachines'), false)
  const start = provider.calls.length
  const denied = await endOrResume(a.runId, 'end', otherWorkspaceId)
  assert.equal(denied.status, 404)
  assert.deepEqual(await denied.json(), { error: 'Thread unavailable' })
  assert.deepEqual(provider.calls.slice(start), [], 'workspace mismatch does not reach the bridge')

  provider.loseParkAcknowledgement.add(a.admitted.operationId)
  const unconfirmed = await endOrResume(a.runId, 'end')
  assert.equal(unconfirmed.status, 503)
  assert.deepEqual(await unconfirmed.json(), { error: 'Thread machine unavailable' })
  const grant = {
    ownerId: owner, workspaceId, taskId: issueId, repositoryKey: a.admitted.repositoryKey,
    runId: a.runId, operationId: a.admitted.operationId, expiresAt: 0, metered: true,
  }
  assert.deepEqual(provider.calls.slice(start), ['/v1/status', '/v1/park'].map(path => ({ path, grant })))
  assert.equal(a.op.state, 'stopped', 'the provider applied the stop even though its receipt was lost')
  const pending = await receipt(a.runId)
  assert.ok(pending?.lifecycleAt, 'unconfirmed cleanup leaves a persisted retry')
  assert.deepEqual([pending.state, pending.runStatus, pending.phase, pending.operationId, pending.sandboxId, pending.activeDeviceToken],
    ['ended', 'stopped', 'retire_failed', a.admitted.operationId, a.op.instanceId, false])
  assert.deepEqual(await receipt(b.runId), sibling)

  // No caller chooses a retry target. The normal clock selector and bounded
  // recovery owner read the durable rows; the lost ACK takes the status path.
  assert.ok((await runRecoveryDueSweeps(appPool, { factoryLifecycle: false })).due.has('taskMachines'))
  const retry = provider.calls.length
  assert.deepEqual(await reconcileDueThreadMachines(appPool), { reconciled: 1, pending: 0 })
  assert.deepEqual(provider.calls.slice(retry), ['/v1/status', '/v1/compute-meter'].map(path => ({ path, grant })),
    'recovery observes the same stopped operation and never issues another Park')
  const retired = await receipt(a.runId)
  assert.ok(retired)
  assert.deepEqual([retired.state, retired.phase, retired.operationId, retired.sandboxId, retired.lifecycleAt],
    ['ended', 'retired', a.admitted.operationId, null, null])
  assert.deepEqual(await receipt(b.runId), sibling, 'the other Work Thread keeps its operation, deadline and live device')

  const replay = provider.calls.length
  const finished = await endOrResume(a.runId, 'end')
  assert.equal(finished.status, 200)
  assert.deepEqual(await finished.json(), { runId: a.runId, state: 'ended' })
  assert.deepEqual(await reconcileDueThreadMachines(appPool), { reconciled: 0, pending: 0 })
  assert.deepEqual(provider.calls.slice(replay), [], 'a confirmed retirement no longer selects a provider call')
  const retained = await endOrResume(b.runId, 'resume')
  assert.equal(retained.status, 200)
  assert.deepEqual(await retained.json(), { runId: b.runId, state: 'running' })
  assert.deepEqual(provider.calls.slice(replay).map(({ path, grant: { runId, operationId } }) => [path, runId, operationId]),
    [['/v1/status', b.runId, b.admitted.operationId]])
  assert.equal(b.op.state, 'running')
  const resumed = await receipt(b.runId)
  assert.ok(resumed?.activeDeviceToken)
  assert.deepEqual([resumed.threadId, resumed.operationId, resumed.sandboxId, resumed.state],
    [sibling.threadId, sibling.operationId, sibling.sandboxId, 'running'])
  assert.deepEqual(provider.errors, [])
})
