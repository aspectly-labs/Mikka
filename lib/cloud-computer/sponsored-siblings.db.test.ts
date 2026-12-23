import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import test, { type TestContext } from 'node:test'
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

const fixtureOrigin = 'https://worker.example.invalid/mikka'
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
      const envelope = JSON.parse(Buffer.concat(chunks).toString()) as { grant: Record<string, unknown> }
      assert.equal('threadId' in envelope.grant, false, 'the actual Worker grant retains the existing wire format')
      const grant = machineGrant(envelope.grant)
      const path = request.url ?? ''
      calls.push({ path, grant })
      if (path === '/v1/open') {
        assert.ok(grant.expiresAt > Date.now())
        const instanceId = createHash('sha256').update(workspaceName(grant)).digest('hex')
        assert.equal(operations.has(grant.operationId), false)
        operations.set(grant.operationId, {
          grant, instanceId, state: 'running',
          checkpoint: { id: randomUUID(), sha256: createHash('sha256').update(grant.runId).digest('hex') },
        })
        return reply({ state: 'running', instanceId })
      }
      const op = operations.get(grant.operationId)
      assert.ok(op && sameGrant(op.grant, grant), 'the bridge received the exact accepted tuple')
      if (path === '/v1/status') return reply(op.state === 'running' ? { state: 'running', instanceId: op.instanceId } : settled(op))
      assert.equal(path, '/v1/park')
      assert.equal(grant.expiresAt, 0, 'release cannot convey live access')
      op.state = 'stopped'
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
        callback(new Error('Unexpected external request in sponsored fixture'), null)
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
  return { calls, operations, errors }
}

// Timeout includes the complete PostgreSQL migration chain and two normal worker registration handshakes.
test('cleanup of one accepted Work Thread cannot release its same-Task sibling operation', { skip: !dbUrl, timeout: 150_000 }, async t => {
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
  const { confirmOwnedTaskMachine, releaseOwnedCloudflareTaskMachine } = await import('../eve/cloudflare-task-bridge')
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
  }>(`SELECT t.id AS "threadId",m."operationId",m.lifecycle->>'sponsoredRepositoryKey' AS "repositoryKey",m."sandboxId",m.state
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
  assert.notEqual(a.admitted.threadId, b.admitted.threadId)
  assert.notEqual(a.admitted.operationId, b.admitted.operationId)
  assert.notEqual(a.admitted.repositoryKey, b.admitted.repositoryKey)
  assert.notEqual(a.admitted.sandboxId, b.admitted.sandboxId)

  const start = provider.calls.length
  await assert.rejects(() => releaseOwnedCloudflareTaskMachine(pool, actor, a.runId, b.admitted.operationId), /unavailable/)
  await assert.rejects(() => releaseOwnedCloudflareTaskMachine(pool, actor, b.runId, a.admitted.operationId), /unavailable/)
  assert.deepEqual(provider.calls.slice(start), [], 'crossed accepted receipts never reach the provider')
  assert.deepEqual(await releaseOwnedCloudflareTaskMachine(pool, actor, a.runId, a.admitted.operationId), {
    instanceId: a.op.instanceId, ...a.op.checkpoint,
  })
  assert.deepEqual(provider.calls.slice(start), ['/v1/status', '/v1/park'].map(path => ({
    path, grant: {
      ownerId: owner, workspaceId, taskId: issueId, repositoryKey: a.admitted.repositoryKey,
      runId: a.runId, operationId: a.admitted.operationId, expiresAt: 0, metered: true,
    },
  })))
  assert.equal(a.op.state, 'stopped')
  assert.deepEqual(await receipt(b.runId), b.admitted, 'the other Work Thread retains its accepted operation')
  await confirmOwnedTaskMachine(pool, actor, b.runId)
  assert.equal(b.op.state, 'running')
  assert.deepEqual(provider.errors, [])
})
