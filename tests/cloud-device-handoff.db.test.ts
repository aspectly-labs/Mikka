import { seedBoundBot } from './support/workspace-admin-db'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { observePoolCommits } from '../lib/db/commit-effects'
import { orderMigrations } from '../scripts/migration-order.mjs'
import { isE2eTarget, E2E_DB_RULE } from './helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { sealSecret, userE2bKeyAad } from '../lib/secrets/crypto'
import { seedRunProjectResources } from './helpers/run-project-resources'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(isE2eTarget(url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail('REQUIRE_DB=1 needs an isolated E2E_DATABASE_URL')

test('admitted Cloud tasks recover only on their original cloud with a current machine binding', { skip: !url, timeout: 180_000 }, async t => {
  const admin = new Pool({ connectionString: url, max: 1 })
  const database = `cloud_handoff_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!); target.pathname = `/${database}`
  const pool = new Pool({ connectionString: target.toString(), max: 8 })
  observePoolCommits(pool)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  let machines: Awaited<ReturnType<typeof fakeThreadMachines>> | undefined
  const scoped = { MIKKA_DATABASE_URL: target.toString(), DATABASE_URL: target.toString(),
    MIKKA_DATABASE_URL_UNPOOLED: target.toString(), DATABASE_URL_UNPOOLED: target.toString(),
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'), E2B_API_KEY: 'synthetic-cloud-handoff-e2b-key' }
  const previous = Object.fromEntries(Object.keys(scoped).map(name => [name, process.env[name]]))
  Object.assign(process.env, scoped)
  try {
    const directory = new URL('../drizzle/', import.meta.url)
    for (const migration of orderMigrations((await readdir(directory)).filter(name => name.endsWith('.sql')))) await pool.query(await readFile(new URL(migration, directory), 'utf8'))
    const next = await import('@/lib/server-runtime/server')
    mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after() {} } })
    const workflow = await import('workflow/api')
    let cloudWorkflows = 0
    mock.module('workflow/api', { namedExports: { ...workflow, start: async () => { cloudWorkflows++; return { runId: 'synthetic-workflow' } } } })
    const { queueFactoryCloudRun } = await import('../lib/factory/queue-cloud')
    const { claimCloudRun, claimLocalRun } = await import('../lib/computer/claim')
    const { threadPromptView } = await import('../lib/thread-prompt')
    const { readFactoryInput } = await import('../lib/factory/worker-input')
    const { issueRunToken, verifyRunToken } = await import('../lib/mcp/worker')
    const { validateRunApiKey } = await import('../lib/model-api-keys')
    appPool = (await import('../lib/db')).pool; workspacePool = (await import('../lib/workspace-db')).workspacePool
    const harnesses = [{ harness: 'codex', installed: true, toolApproval: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }]
    machines = await fakeThreadMachines(pool, harnesses)
    const { reclaimLostRuns, latestCheckpoint } = await import('../lib/run-leases')

    async function fixture({ destination, projectResources, readOnly = false }: {
      destination?: 'cloud'; projectResources?: boolean; readOnly?: boolean
    } = {}) {
      const id = randomUUID(), userId = `cloud-handoff-${id}`, workspaceId = randomUUID(), botId = randomUUID(), issueId = randomUUID()
      const parentDevice = randomUUID(), agentId = randomUUID(), repoId = randomUUID(), keyId = randomUUID(), deviceB = randomUUID(), agentB = randomUUID()
      const remoteKey = `v2/github.com/mikka-ci/cloud-handoff-${id}`, remoteUrl = `https://github.com/mikka-ci/cloud-handoff-${id}.git`
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [userId, `${userId}@example.invalid`])
      await pool.query('INSERT INTO issue_prefixes("userId",prefix) VALUES($1,\'CHOF\')', [userId])
      await pool.query('INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1,$2,\'Cloud handoff fixture\',\'team\')', [workspaceId, userId])
      await pool.query('INSERT INTO mikka_workspace_entitlements("workspaceId",plan,source) VALUES($1,\'pro\',\'cloud\')', [workspaceId])
      await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$3,\'admin\',\'active\')', [workspaceId, userId, `${userId}@example.invalid`])
      for (const [device, agent, kind] of [[parentDevice, agentId, 'cloud'], [deviceB, agentB, 'local']]) {
        await pool.query('INSERT INTO devices(id,"ownerId",name,kind,enabled,harnesses,"protocolVersion","lastSeenAt","sessionOpenedAt") VALUES($1,$2,$3,$4,true,$5,3,now(),now())', [device, userId, kind, kind, JSON.stringify(harnesses)])
        await pool.query('INSERT INTO agents(id,"userId","deviceId",harness,name) VALUES($1,$2,$3,\'codex\',$4)', [agent, userId, device, kind])
      }
      await pool.query('INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl","baseBranch") VALUES($1,$2,$3,$4,$5,\'main\')', [repoId, userId, parentDevice, remoteKey, remoteUrl])
      await pool.query('INSERT INTO cloud_machines("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady") VALUES($1,$2,$3,$4,$5,\'running\',true)', [workspaceId, userId, randomUUID(), `synthetic-parent-${id}`, parentDevice])
      const e2b = sealSecret('synthetic-provider-fixture', userE2bKeyAad(userId))
      await pool.query('INSERT INTO user_e2b_keys("userId",ciphertext,iv,"keyVersion",last4) VALUES($1,$2,$3,$4,\'test\')', [userId, e2b.ciphertext, e2b.iv, e2b.keyVersion])
      const key = sealSecret('synthetic-model-fixture', ['model_api_key', keyId, userId].join('\0'))
      await pool.query('INSERT INTO model_api_keys(id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models) VALUES($1,$2,\'openai\',\'openai\',$3,$4,$5,\'test\',\'["gpt-5"]\')', [keyId, userId, key.ciphertext, key.iv, key.keyVersion])
      await pool.query('INSERT INTO issues(id,"userId","workspaceId","ownershipState",title,content,status,priority,scope) VALUES($1,$2,$3,\'bound\',\'Cloud handoff task\',\'{"type":"doc","attrs":{"mikka":{"number":1}},"content":[]}\',\'todo\',\'normal\',\'workspace\')', [issueId, userId, workspaceId])
      const resources = projectResources ? await seedRunProjectResources(pool, { ownerId: userId, workspaceId, issueId,
        repositoryKey: remoteKey, runtime: 'cloud', harness: 'codex' }) : undefined
      await seedBoundBot(pool, workspaceId, userId, { id: botId, name: 'Cloud handoff Bot', environmentId: resources?.environment?.id })
      await pool.query('INSERT INTO bot_desktops("botId","workspaceId","ownerId",display) VALUES($1,$2,$3,1)', [botId, workspaceId, userId])
      await pool.query('INSERT INTO bot_cloud_runtimes ("botId","ownerId","workspaceId",harness,"agentId","repoId") VALUES ($1,$2,$3,\'codex\',$4,$5)', [botId, userId, workspaceId, agentId, repoId])
      const sourceEventId = randomUUID()
      await pool.query('INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt") VALUES($1::uuid,$2,$3,$4,\'user_message\',$1::text,$5,now())', [sourceEventId, userId, botId, issueId,
        JSON.stringify({ text: 'Keep the current goal and receipts.', ...(destination ? { taskDestination: { kind: destination } } : {}) })])
      const actor = { userId, workspaceId }
      const { runId } = await queueFactoryCloudRun(pool, actor, { botId, issueId, agentId, deviceRepoId: repoId, sourceEventId, readOnly, title: 'Cloud handoff task', body: 'Keep the current goal and receipts.', model: 'gpt-5', apiKeyId: keyId, idempotencyKey: randomUUID() })
      const initial = await machines!.start(actor, runId)
      const machine = (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [runId])).rows[0]
      assert.equal(machine.state, 'running')
      assert.equal(machine.deviceId, initial.deviceId)
      const now = new Date()
      await pool.query('UPDATE agent_runs SET status=\'running\',"startedAt"=$2,"leaseExpiresAt"=$3,"sessionId"=\'cloud-native-session\' WHERE id=$1', [runId, new Date(now.getTime() - 180_000), new Date(now.getTime() - 1_000)])
      await pool.query('UPDATE devices SET "lastSeenAt"=$2,"sessionClosedAt"=clock_timestamp() WHERE id=$1', [machine.deviceId, new Date(now.getTime() - 120_000)])
      await pool.query('INSERT INTO run_checkpoints("runId","baseCommit",patch,files,"updatedAt","userId","takenAt") VALUES($1,$2,$3,1,$4,$5,$4)', [runId, 'a'.repeat(40), gzipSync('diff --git a/current.txt b/current.txt\n'), now, userId])
      const source = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
      const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1', [runId])).rows[0]
      const { token } = await issueRunToken({ id: runId, userId })
      if (readOnly) {
        assert.equal(source.agentDefinition.readOnly, true)
        assert.equal(source.agentDefinition.repositoryAdmission, undefined)
      } else assert.equal(source.agentDefinition.repositoryAdmission.deviceId, machine.deviceId, 'normal cloud provisioning relocated the admitted receipt')
      assert.notEqual(machine.deviceId, parentDevice)
      return { userId, workspaceId, botId, issueId, runId, deviceB, keyId, agentId, repoId, source, task, machine, now, token, resources, remoteKey }
    }

    for (const mutation of ['repository', 'environment-revision', 'environment-archive', 'project-archive', 'legacy-environment', 'legacy-branch'] as const)
      await t.test(`lost cloud Run refuses ${mutation} before a child or any VM handoff`, async () => {
        const legacy = mutation.startsWith('legacy-')
        const f = await fixture({ projectResources: !legacy })
        let resources = f.resources
        if (legacy) {
          const definition = structuredClone(f.source.agentDefinition)
          delete definition.projectExecution
          const { workerDefinitionDigest } = await import('../lib/agent-kit/worker-digest')
          definition.definitionDigest = workerDefinitionDigest(definition)
          await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [f.runId, JSON.stringify(definition)])
          resources = await seedRunProjectResources(pool, { ownerId: f.userId, workspaceId: f.workspaceId, issueId: f.issueId,
            repositoryKey: f.remoteKey, runtime: 'cloud', harness: 'codex', environment: mutation !== 'legacy-branch' })
        }
        if (mutation === 'legacy-branch') await resources!.refuse('branch')
        else if (mutation !== 'legacy-environment') await resources!.refuse(mutation)
        const before = (await pool.query('SELECT "agentDefinition",report,"sessionId" FROM agent_runs WHERE id=$1', [f.runId])).rows[0]
        const checkpoint = await latestCheckpoint(f.runId), beforeWorkflows = cloudWorkflows
        await reclaimLostRuns(f.userId, f.now)
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "retryOf"=$1', [f.runId])).rows[0].n, 0)
        assert.equal(cloudWorkflows, beforeWorkflows)
        assert.deepEqual((await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0], f.machine)
        assert.deepEqual((await pool.query('SELECT "agentDefinition",report,"sessionId" FROM agent_runs WHERE id=$1', [f.runId])).rows[0], before)
        assert.deepEqual(await latestCheckpoint(f.runId), checkpoint)
        assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [f.runId])).rows[0].status, 'failed',
          'the expired source may record its legal terminal fact without authorizing another execution')
      })

    for (const mode of ['automatic', 'explicit', 'read-only'] as const) await t.test(`${mode} cloud recovery issues one worker for the original task and account`, async () => {
      const f = await fixture({ readOnly: mode === 'read-only', destination: mode === 'explicit' ? 'cloud' : undefined })
      const actor = { userId: f.userId, workspaceId: f.workspaceId }
      if (mode === 'explicit') assert.deepEqual((await pool.query('SELECT payload->\'taskDestination\' AS destination FROM coordinator_events WHERE id=$1', [f.task.sourceEventId])).rows[0].destination, { kind: 'cloud' })
      const beforeWorkflows = cloudWorkflows, beforePublications = machines!.publications
      const { rows: [oldToken] } = await pool.query('SELECT id FROM device_tokens WHERE "boundDeviceId"=$1 AND "revokedAt" IS NULL', [f.source.deviceId])
      assert.ok(oldToken)
      const safePoint = { session: 'exited', checkpoint: 'ready', checkpointTakenAt: f.now.toISOString(), observedAt: f.now.toISOString() }
      await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1', [f.runId, { safePoint }])
      await Promise.all(Array.from({ length: 3 }, () => reclaimLostRuns(f.userId, f.now)))
      const children = (await pool.query('SELECT r.*,d.kind AS "deviceKind" FROM agent_runs r JOIN devices d ON d.id=r."deviceId" WHERE r."retryOf"=$1', [f.runId])).rows
      assert.equal(children.length, 1)
      const child = children[0]
      assert.equal(child.status, 'queued')
      assert.equal(child.deviceKind, 'cloud')
      assert.equal(child.deviceId, f.source.deviceId)
      assert.notEqual(child.deviceId, f.deviceB)
      assert.equal(child.agentId, f.source.agentId)
      assert.equal(child.attempt, 2)
      const { rows: retried } = await pool.query(`SELECT payload FROM coordinator_events WHERE "runId"=$1 AND kind='run_retried'`, [f.runId])
      assert.equal(retried.length, 1)
      assert.equal(retried[0].payload.retryRunId, child.id)
      assert.deepEqual(retried[0].payload.movedTo, { kind: 'cloud' })
      assert.equal(f.source.parentRunId, null)
      assert.ok(f.source.thread_id)
      assert.equal(child.thread_id, f.source.thread_id)
      assert.equal(child.parentRunId, null)
      assert.equal(child.threadRelation, null)
      const { latestTaskRun } = await import('../lib/thread-dispatch')
      assert.equal((await latestTaskRun(pool, f.userId, f.issueId))?.id, child.id)
      assert.equal(cloudWorkflows, beforeWorkflows + 1)
      assert.equal(machines!.publications, beforePublications + 1)
      assert.deepEqual(child.agentDefinition.repositoryAdmission, f.source.agentDefinition.repositoryAdmission)
      assert.deepEqual(child.agentDefinition.executionIdentity.billingAccount, f.source.agentDefinition.executionIdentity.billingAccount)
      assert.deepEqual(child.agentDefinition.taskCompute, f.source.agentDefinition.taskCompute)
      assert.equal(child.agentDefinition.taskCompute.provider, 'e2b')
      assert.equal(child.agentDefinition.executionIdentity.outputOwner, f.userId)
      assert.equal(child.agentDefinition.definitionDigest, f.source.agentDefinition.definitionDigest)
      assert.equal(child.sessionId, null)
      const { rows: bindings } = await pool.query(`SELECT m."ownerId",m."workspaceId",m."botId",m."issueId",m."sandboxId",m."deviceId",m."repoId",m.state
        FROM computer_run_bindings b JOIN thread_machines m USING ("runId","ownerId","workspaceId","botId") WHERE b."runId"=$1`, [child.id])
      assert.deepEqual(bindings, [{ ownerId: f.userId, workspaceId: f.workspaceId, botId: f.botId, issueId: f.issueId,
        sandboxId: f.machine.sandboxId, deviceId: f.machine.deviceId, repoId: f.machine.repoId, state: 'running' }])
      assert.deepEqual((await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0], { state: 'ended', sandboxId: null })
      assert.ok((await pool.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1', [oldToken.id])).rows[0].revokedAt)
      assert.equal(await verifyRunToken(new Request('http://127.0.0.1/mikka/api/mcp'), f.token), undefined)
      const current = (await pool.query('SELECT t.*,a."runId",a.output FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE t.id=$1', [f.task.id])).rows[0]
      assert.equal(current.runId, child.id)
      assert.equal(current.sourceEventId, f.task.sourceEventId)
      assert.equal(current.output.requestEpoch, f.task.sourceEventId)
      assert.equal(child.prompt, f.source.prompt)
      assert.equal(child.promptTaskStart, f.source.promptTaskStart)
      assert.equal(child.promptTaskLength, f.source.promptTaskLength)
      assert.equal(child.agentDefinition.inputDigest, f.source.agentDefinition.inputDigest)
      const input = await readFactoryInput(pool, f.task.id, child.agentDefinition.inputDigest)
      assert.ok(input)
      if (mode !== 'read-only') assert.equal(input.prompt, 'Keep the current goal and receipts.')
      assert.ok(input.inputContext.every(block => block.kind !== 'recovery'), 'recovery is added just once at claim')
      const visible = threadPromptView(child.prompt, child.promptTaskStart, child.promptTaskLength)
      assert.equal(visible.task, threadPromptView(f.source.prompt, f.source.promptTaskStart, f.source.promptTaskLength).task)
      assert.doesNotMatch(visible.task, /Host task handoff|## This run is a retry/)
      const checkpoint = await latestCheckpoint(child.retryOf)
      assert.ok(checkpoint)
      assert.equal(checkpoint.baseCommit, 'a'.repeat(40))
      const { rows: [handoff] } = await pool.query(`SELECT result FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='task_handoff'
        AND result->'checkpoint'->>'runId'=$2`, [f.task.id, f.runId])
      assert.equal(handoff.result.requestEpoch, f.task.sourceEventId)
      assert.equal(handoff.result.checkpoint.files, 1)
      for (const text of [child.prompt, JSON.stringify(input), JSON.stringify(handoff.result)]) {
        assert.doesNotMatch(text, /current\.txt/)
        assert.ok(!text.includes(checkpoint.patch))
      }
      const lease = new Date(Date.now() + 90_000)
      assert.equal((await validateRunApiKey(pool, child.id, f.keyId)).ownerId, f.userId)
      assert.equal(await claimLocalRun(pool, child.id, f.deviceB, lease), 'unavailable')
      assert.equal(await claimCloudRun(pool, { ...actor, userId: randomUUID() }, child.id, child.deviceId, lease, null), null)
      assert.equal(await claimCloudRun(pool, { ...actor, workspaceId: randomUUID() }, child.id, child.deviceId, lease, null), null)
      assert.equal((await claimCloudRun(pool, actor, child.id, child.deviceId, lease, null, undefined, undefined, false))?.ownerId, f.userId)
      await reclaimLostRuns(f.userId, f.now)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "retryOf"=$1', [f.runId])).rows[0].n, 1)
      assert.equal(machines!.publications, beforePublications + 1)
    })

    await t.test('an unconfirmed native exit leaves the cloud retry queued without publishing another worker', async () => {
      const f = await fixture()
      const beforeWorkflows = cloudWorkflows, beforePublications = machines!.publications
      await reclaimLostRuns(f.userId, f.now)
      await reclaimLostRuns(f.userId, f.now)
      const { rows: children } = await pool.query(`SELECT r.status,r."deviceId",r."agentId",b."ownerId",m."sandboxId" FROM agent_runs r
        LEFT JOIN computer_run_bindings b ON b."runId"=r.id LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r."retryOf"=$1`, [f.runId])
      assert.deepEqual(children, [{ status: 'queued', deviceId: f.source.deviceId, agentId: f.source.agentId, ownerId: f.userId, sandboxId: null }])
      assert.equal(cloudWorkflows, beforeWorkflows)
      assert.equal(machines!.publications, beforePublications)
      assert.deepEqual((await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0],
        { state: 'running', sandboxId: f.machine.sandboxId })
    })

    for (const mutation of ['missing', 'ended', 'wrong-device'] as const) await t.test(`an unproven ${mutation} cloud machine cannot bypass the stop boundary`, async () => {
      const f = await fixture()
      const beforePublications = machines!.publications
      if (mutation === 'missing') await pool.query('DELETE FROM thread_machines WHERE "runId"=$1', [f.runId])
      else if (mutation === 'ended') await pool.query('UPDATE thread_machines SET state=\'ended\',"endedAt"=now() WHERE "runId"=$1', [f.runId])
      else await pool.query('UPDATE thread_machines SET "deviceId"=$2 WHERE "runId"=$1', [f.runId, f.deviceB])
      await reclaimLostRuns(f.userId, f.now)
      assert.equal(machines!.publications, beforePublications)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "retryOf"=$1', [f.runId])).rows[0].n, 0)
      assert.equal((await pool.query('SELECT status FROM factory_tasks WHERE id=$1', [f.task.id])).rows[0].status, 'blocked')
    })
    await t.test('a recovery pass waiting for the task lock leaves a replacement cloud generation untouched', async () => {
      const f = await fixture()
      const beforePublications = machines!.publications
      const held = await pool.connect()
      let recovery: Promise<void> | undefined
      try {
        await held.query('BEGIN')
        await held.query('SELECT id FROM factory_tasks WHERE id=$1 FOR UPDATE', [f.task.id])
        recovery = reclaimLostRuns(f.userId, f.now)
        const deadline = Date.now() + 5_000
        while (!(await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%factory_tasks%' AND pid<>pg_backend_pid()`)).rowCount) {
          assert.ok(Date.now() < deadline, 'recovery must reach the current Task lock')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        await held.query('UPDATE thread_machines SET "operationId"=$2,"sandboxId"=$3 WHERE "runId"=$1', [f.runId, randomUUID(), `replacement-${randomUUID()}`])
        await held.query('COMMIT')
      } finally { await held.query('ROLLBACK'); held.release(); await recovery }
      assert.equal(machines!.publications, beforePublications)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "retryOf"=$1', [f.runId])).rows[0].n, 0)
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [f.runId])).rows[0].status, 'running')
      assert.equal((await pool.query('SELECT state FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0].state, 'running')
    })

    for (const explicitCloud of [false, true]) await t.test(`${explicitCloud ? 'An explicit' : 'An automatic'} cloud continuation preserves the account on its new request epoch`, async () => {
      const f = await fixture()
      await pool.query('UPDATE agent_runs SET status=\'succeeded\',"finishedAt"=now(),"leaseExpiresAt"=NULL WHERE id=$1', [f.runId])
      const sourceEventId = randomUUID()
      await pool.query('INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt") VALUES($1::uuid,$2,$3,$4,\'user_message\',$1::text,$5,now())', [sourceEventId, f.userId, f.botId, f.issueId,
        JSON.stringify({ text: 'Continue under the latest owner request.', source: 'thread_continuation', previousRunId: f.runId, ...(explicitCloud ? { taskDestination: { kind: 'cloud' } } : {}) })])
      const input = { botId: f.botId, issueId: f.issueId, agentId: f.agentId, deviceRepoId: f.repoId, sourceEventId, threadRunId: f.runId,
        title: 'Cloud handoff task', body: 'Continue under the latest owner request.', model: 'gpt-5', apiKeyId: f.keyId, idempotencyKey: randomUUID() }
      const actor = { userId: f.userId, workspaceId: f.workspaceId }
      const continued = await queueFactoryCloudRun(pool, actor, input)
      const next = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [continued.runId])).rows[0]
      assert.equal(next.agentId, f.source.agentId)
      assert.deepEqual(next.agentDefinition.executionIdentity.billingAccount, f.source.agentDefinition.executionIdentity.billingAccount)
      assert.equal(next.agentDefinition.taskCompute.provider, f.source.agentDefinition.taskCompute.provider)
      const current = (await pool.query('SELECT t.id,t."sourceEventId",a.output FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE t.id=$1', [f.task.id])).rows[0]
      assert.equal(current.sourceEventId, sourceEventId)
      assert.equal(current.output.requestEpoch, sourceEventId)
      assert.equal((await queueFactoryCloudRun(pool, actor, input)).runId, continued.runId)
      await assert.rejects(queueFactoryCloudRun(pool, actor, { ...input, readOnly: true }), /factoryReplayMismatch/)
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [f.runId])).rows[0].agentDefinition,
        f.source.agentDefinition, 'the historical source snapshot stays immutable')
    })
  } finally {
    machines?.restore(); mock.restoreAll()
    await (await import('../lib/builtin-gateway/runtime')).builtinGateway()?.stop()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
  }
})
