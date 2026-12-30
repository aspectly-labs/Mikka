// Real PostgreSQL, preference selection, cloud queue, provider completion and
// task-machine admission. Only model catalogue IO, E2B provisioning and the
// external lifecycle launch are fixtures. No paid provider or cloud is called;
// worker snapshots are created by the ordinary queue and never edited here.
import assert from 'node:assert/strict'
import { threadBranchMessage } from './support/thread-branch-fixture'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { emptyRunReport } from '@mikka/protocol/run'
import type { OrderEntry } from '../lib/model-order-plan'
import { dbUrl, seedIssue, seedProjectTasks, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { assignTaskEnvironment } from './helpers/run-project-resources'

test('cloud provider recovery keeps the thread\'s Agent, preserves scope and uses fresh task machines without waking its parent', { skip: !dbUrl }, async t => {
  const names = ['MIKKA_EDITION', 'MIKKA_LITELLM_URL', 'MIKKA_LITELLM_MASTER_KEY', 'WORKSPACE_SECRETS_KEY', 'MIKKA_BYOS_ENABLED', 'MIKKA_CLOUD_COMPUTER_TASKS', 'MIKKA_FACTORY_ROUTING_ENABLED', 'MIKKA_FACTORY_LIFECYCLE_ENABLED', 'MIKKA_PUBLIC_POSTHOG_KEY', 'NEXT_PUBLIC_POSTHOG_KEY'] as const
  const saved = new Map(names.map(name => [name, process.env[name]]))
  process.env.MIKKA_EDITION = 'community'
  process.env.MIKKA_LITELLM_URL = 'https://models.example.test/v1'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-cloud-fallback'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  process.env.MIKKA_BYOS_ENABLED = '1'
  process.env.MIKKA_CLOUD_COMPUTER_TASKS = '1'
  process.env.MIKKA_FACTORY_ROUTING_ENABLED = '1'
  process.env.MIKKA_FACTORY_LIFECYCLE_ENABLED = '1'
  delete process.env.MIKKA_PUBLIC_POSTHOG_KEY
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY
  let networkAttempts = 0
  t.mock.method(globalThis, 'fetch', async () => { networkAttempts++; throw new Error('Unexpected network request in cloud provider fixture') })
  const next = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest: next.RouteRequest, RouteResponse: next.RouteResponse, after: () => {} } })
  const lifecycleStarts: { actor: { userId: string; workspaceId: string }; previousRunId: string | null; runId: string; providerContinuation: boolean }[] = []
  const start = mock.fn(async (_workflow: unknown, args: [{ userId: string; workspaceId: string }, string | null, string, boolean]) => {
    lifecycleStarts.push({ actor: args[0], previousRunId: args[1], runId: args[2], providerContinuation: args[3] })
    return { runId: 'synthetic-lifecycle' }
  })
  mock.module('workflow/api', { namedExports: { start } })

  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { observePoolCommits } = await import('../lib/db/commit-effects')
  observePoolCommits(pool)
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const workers = ['claude_code', 'codex'].map(harness => ({ harness, installed: true, subscriptionBroker: true, toolApproval: true }))
  const machines = await fakeThreadMachines(pool, workers)
  const { threadMachineProvider, ensureThreadMachine, threadMachineAction } = await import('../lib/cloud-computer/thread-machines')
  const { ensureBotCloudRuntime } = await import('../lib/computer/auto-runtime')
  const { chooseCloudRunModel } = await import('../lib/computer/run-model')
  await (await import('./support/coordinator-wake')).isolateCoordinatorWakes(t)
  const { queueFactoryCloudRun } = await import('../lib/factory/queue-cloud')
  const { ensureDeviceRepository } = await import('../lib/device-repositories')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { providerContinuationMatches, recoverProviderFailure, launchProviderContinuation } = await import('../lib/run-provider-fallback')
  const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
  const { factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
  const { withDeviceDatabaseAuthority, DeviceAuthorityRevoked } = await import('../lib/db/device-scope')
  const { resolveModelDispatch } = await import('../lib/model-dispatch')
  const { setE2BKey } = await import('../lib/secrets/e2b')
  const keys = await import('../lib/model-api-keys')
  const order = await import('../lib/model-order')
  const { entryKey } = await import('../lib/model-order-plan')
  const resources = await import('../lib/project-resources/store')
  const { createOwnedBot } = await import('../lib/bot-create')
  const users: string[] = [], workspaces: string[] = []
  type Placement = { userId: string; botId: string; issueId: string; agentId: string; deviceId: string; deviceRepoId: string }
  const launchPlacements = new Map<string, Placement>()
  const createFixtureMachine = threadMachineProvider.create
  // Observe the committed queue at the existing E2B creation boundary, before
  // ensureThreadMachine relocates it to its dedicated task device.
  threadMachineProvider.create = async (template, operationId, metadata, ownerId) => {
    const { rows: [placement] } = await pool.query<Placement>('SELECT "userId","botId","issueId","agentId","deviceId","deviceRepoId" FROM agent_runs WHERE id=$1 AND "userId"=$2', [metadata.runId, ownerId])
    assert.ok(placement)
    launchPlacements.set(metadata.runId, placement)
    return createFixtureMachine(template, operationId, metadata, ownerId)
  }
  t.after(async () => {
    machines.restore()
    try {
      await pool.query('DELETE FROM coordinator_events WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM model_order_entries WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM model_order_settings WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM model_api_keys WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM cloud_machines WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM device_tokens WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM agents WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM devices WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM issues WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM bots WHERE "ownerId"=ANY($1)', [users])
      await pool.query('DELETE FROM user_e2b_keys WHERE "userId"=ANY($1)', [users])
      await workspacePool.query('DELETE FROM workspace_task_environments WHERE "workspaceId"=ANY($1)', [workspaces])
      await workspacePool.query('DELETE FROM workspace_projects WHERE "workspaceId"=ANY($1)', [workspaces])
      await workspacePool.query('DELETE FROM workspace_environments WHERE "workspaceId"=ANY($1)', [workspaces])
      await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=ANY($1)', [workspaces])
      await pool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1)', [workspaces])
      await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [users])
    } finally {
      for (const name of names) { const value = saved.get(name); if (value === undefined) delete process.env[name]; else process.env[name] = value }
      await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
    }
  })

  const runtime = async (botId: string, harness: string) => (await pool.query<{ agentId: string; deviceId: string; repoId: string }>(`
    SELECT rt."agentId",a."deviceId",rt."repoId" FROM bot_cloud_runtimes rt JOIN agents a ON a.id=rt."agentId"
    WHERE rt."botId"=$1 AND rt.harness=$2`, [botId, harness])).rows[0]
  const parentSnapshot = async (actor: { userId: string; workspaceId: string }) => (await pool.query(
    'SELECT to_jsonb(m) AS machine,to_jsonb(d) AS device FROM cloud_machines m JOIN devices d ON d.id=m."deviceId" WHERE m."ownerId"=$1 AND m."workspaceId"=$2',
    [actor.userId, actor.workspaceId])).rows[0]
  const row = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
  const children = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE "retryOf"=$1', [runId])).rows
  // B is on the same Agent as A by default: a thread keeps one Agent for life
  // (decision 2026-11-17-1800). `otherAgent` puts B on Codex to prove it is never taken.
  const fixture = async (label: string, withEnvironment = false, otherAgent = false) => {
    const userId = await seedUser(pool, label)
    users.push(userId)
    const workspace = await seedWorkspace(pool, userId, [{ userId, role: 'admin' }])
    workspaces.push(workspace.id)
    const actor = { userId, workspaceId: workspace.id }
    const environmentConfiguration = { runtime: 'cloud' as const, variables: { FALLBACK_MODE: 'original' } }
    const environment = withEnvironment
      ? await resources.saveEnvironment(userId, { workspaceId: workspace.id, name: 'Cloud fallback environment', configuration: environmentConfiguration })
      : undefined
    const { id: botId } = await createOwnedBot({ ownerId: userId, workspaceId: workspace.id }, { name: 'Cloud fixture Bot', shape: 'cercle', environmentId: environment?.id })
    const issueId = await seedIssue(pool, userId, workspace.id)
    const scope = { ownerId: userId, workspaceId: workspace.id, botId }
    await setE2BKey(userId, workspace.id, { apiKey: `e2b-fixture-${randomUUID()}` }, { verify: async () => ({ ok: true }) })
    const addKey = (provider: 'anthropic' | 'openai' | 'deepseek', model: string) => keys.addApiKey(pool, userId,
      { provider, apiKey: `sk-fixture-${randomUUID()}` }, { fetch: (async () => Response.json({ data: [{ id: model }] })) as typeof fetch })
    const secondHarness = otherAgent ? 'codex' as const : 'claude_code' as const, secondModel = otherAgent ? 'fixture-codex-b' : 'fixture-claude-b'
    const first = await addKey('anthropic', 'fixture-claude-a'), second = await addKey(otherAgent ? 'openai' : 'deepseek', secondModel)
    const entries = [{ harness: 'claude_code', model: 'fixture-claude-a', source: { kind: 'api_key', keyId: first.id } },
      { harness: secondHarness, model: secondModel, source: { kind: 'api_key', keyId: second.id } }] satisfies Omit<OrderEntry, 'id'>[]
    await order.changeOrder(pool, scope, { kind: 'location', location: 'cloud' })
    await order.changeOrder(pool, scope, { kind: 'add', entries })
    const stored = (await order.readOrder(pool, scope)).entries
    await order.changeOrder(pool, scope, { kind: 'reorder', ids: entries.map(entry => stored.find(candidate => entryKey(candidate) === entryKey(entry))!.id) })
    const parent = await ensureBotCloudRuntime(pool, actor, botId, { harness: 'claude_code' })
    assert.ok(parent)
    const originalRuntime = await runtime(botId, 'claude_code')
    const remote = `https://github.com/mikka-ci/cloud-fallback-${randomUUID()}.git`
    const repository = await ensureDeviceRepository(userId, originalRuntime.deviceId, remote)
    if (environment) {
      const projectId = randomUUID()
      await pool.query(`INSERT INTO workspace_projects(id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
        VALUES($1,$2,$3,'Cloud fallback resource','','','planned','none','','','','','[]',1)`, [projectId, userId, workspace.id])
      await (await import('../lib/resource-access/projects')).registerProjectAccess(userId, projectId, workspace.id)
      await seedProjectTasks(pool, projectId, [issueId])
      await assignTaskEnvironment(pool, userId, workspace.id, [issueId], environment.id)
    }
    const selected = await chooseCloudRunModel(pool, scope, parent.agentId, 'claude_code', undefined, 'task')
    assert.ok(!('error' in selected), JSON.stringify(selected))
    const { runId } = await queueFactoryCloudRun(pool, actor, { botId, issueId, agentId: parent.agentId, deviceRepoId: repository.id,
      title: 'Inspect the existing repository', body: 'Read-only provider recovery fixture.', readOnly: true, ...selected })
    await machines.start(actor, runId)
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"worktreePath"=$3,
      "startedAt"=now(),"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [runId, `fixture-session-${runId}`, `/tmp/cloud-fallback-${runId}`])
    const admitted = await row(runId)
    assert.equal(admitted.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(admitted.agentDefinition.modelDispatch.location, 'cloud')
    assert.equal(admitted.agentDefinition.apiKey.keyId, first.id)
    assert.equal(admitted.agentDefinition.readOnly, true)
    assert.equal(admitted.agentDefinition.allowLocalRecovery, undefined)
    // A usable local alternative makes staying in cloud a meaningful fence.
    const localDeviceId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses,"lastSeenAt","sessionOpenedAt")
      VALUES ($1,$2,'Available local fixture','local',true,$3,now(),now())`, [localDeviceId, userId, JSON.stringify([workers[otherAgent ? 1 : 0]])])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,$4,'Local fixture')`, [randomUUID(), userId, localDeviceId, secondHarness])
    const local = await resolveModelDispatch(pool, scope, { harness: secondHarness, model: secondModel }, 'local')
    assert.ok(local.kind === 'device' && local.deviceId === localDeviceId && local.model === entries[1].model)
    const priorTarget = await runtime(botId, secondHarness)
    await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "ownerId"=$1 AND "workspaceId"=$2`, [userId, workspace.id])
    // Changing the default for new tasks cannot move this frozen cloud task.
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    return { actor, scope, botId, issueId, runId, admitted, priorTarget, remote: repository.remoteUrl, first, second, secondHarness, secondModel, localDeviceId, environment, environmentConfiguration }
  }
  const complete = (actor: { userId: string }, runId: string) => persistRunCompletion(actor.userId, runId, {
    stopReason: 'provider_failure', report: { ...emptyRunReport('Synthetic terminal provider payment failure.'),
      providerFailure: { kind: 'balance', retryable: false, status: 402, code: 'payment_required' } },
  })

  const flags = ['NODE_ENV', 'MIKKA_FLAG_OVERRIDES', 'MIKKA_CLOUDFLARE_TASKS_DISABLED', 'MIKKA_TASK_MACHINE_PLAN_LIMITS',
    'MIKKA_TASK_MACHINE_BRIDGE_TOKEN', 'E2B_BYO_COMPUTER_TEMPLATE', 'MIKKA_CLOUD_TEMPLATE_MODELS']
  const defaults = flags.map(key => process.env[key])
  t.afterEach(() => flags.forEach((key, index) => {
    const value = defaults[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }))

  await t.test('a replay after a failed Cloudflare launch starts the same committed child', async () => {
    const f = await fixture('provider-cloudflare-replay')
    Object.assign(process.env, { NODE_ENV: 'test', MIKKA_TASK_MACHINE_BRIDGE_TOKEN: randomBytes(32).toString('hex'),
      MIKKA_FLAG_OVERRIDES: JSON.stringify({ 'mikka-task-provider': 'cloudflare' }) })
    start.mock.mockImplementationOnce(async () => { throw new Error('workflow unavailable') })
    await assert.rejects(complete(f.actor, f.runId), /workflow unavailable/)
    const [child] = await children(f.runId)
    assert.equal(child.agentDefinition.executionIdentity.billingAccount.runtime.kind, 'cloudflare_sponsored')
    await complete(f.actor, f.runId)
    assert.deepEqual((await children(f.runId)).map(run => run.id), [child.id])
    assert.deepEqual(lifecycleStarts.filter(item => item.runId === child.id), [
      { actor: f.actor, previousRunId: f.runId, runId: child.id, providerContinuation: true },
    ])
    assert.equal(networkAttempts, 0)
  })

  await t.test('portable workspace authority skips read-only runs and transfers a stopped Cloudflare address', async () => {
    const { previousTaskComputeSource, cloudflareTaskMachineSource } = await import('../lib/cloud-computer/task-compute-provider')
    const { recordSponsoredTaskAllocation } = await import('../lib/cloud-computer/sponsored-lifecycle')
    const f = await fixture('portable-compute-source')
    const { rows: [repository] } = await pool.query('SELECT id,"repoPath" FROM device_repos WHERE id=$1', [f.admitted.deviceRepoId])
    const sameTask = { ...f.actor, issueId: f.issueId, agentId: f.admitted.agentId, botId: f.botId }
    const prior = await seedRun(pool, { ...sameTask, status: 'succeeded' })
    const next = await seedRun(pool, { ...sameTask, status: 'queued' })
    const instanceId = 'c'.repeat(64), priorOperationId = randomUUID(), operationId = randomUUID(), leaseId = randomUUID()
    await pool.query('UPDATE agent_runs SET "createdAt"=now()-interval \'1 hour\' WHERE id=$1', [prior])
    await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","botId","issueId","repoId","operationId",
      "snapshotId","sandboxId",state,"workerLeaseId",lifecycle)
      VALUES ($1,$3,$4,$5,$6,$7,$8,$12,$11,'paused',NULL,'{"portableWorkspaceCapture":"ready"}'),
        ($2,$3,$4,$5,$6,$7,$9,$12,NULL,'starting',$10,'{}')`,
    [prior, next, f.actor.userId, f.actor.workspaceId, f.botId, f.issueId, repository.id, priorOperationId, operationId, leaseId, instanceId, cloudflareTaskMachineSource])
    const scope = { ownerId: f.actor.userId, workspaceId: f.actor.workspaceId,
      issueId: f.issueId, runId: next, repositoryKey: repository.repoPath }
    assert.equal((await previousTaskComputeSource(pool, scope))?.runId, prior)
    const originalThread = (await row(f.runId)).thread_id
    const siblingThread = randomUUID()
    assert.ok(originalThread)
    await pool.query(`INSERT INTO threads(id,workspace_id,owner_id,kind,bot_id,environment_id,issue_id)
      SELECT $2,workspace_id,owner_id,kind,bot_id,environment_id,issue_id FROM threads WHERE id=$1`, [originalThread, siblingThread])
    const sibling = await seedRun(pool, { ...sameTask, status: 'succeeded' })
    await pool.query(`UPDATE agent_runs SET thread_id=$2,"createdAt"=now()-interval '30 minutes' WHERE id=$1`, [sibling, siblingThread])
    await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","botId","issueId","repoId","operationId",
      "snapshotId","sandboxId",state,lifecycle) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'paused','{"portableWorkspaceCapture":"ready"}')`,
    [sibling, f.actor.userId, f.actor.workspaceId, f.botId, f.issueId, repository.id, randomUUID(), cloudflareTaskMachineSource, 'd'.repeat(64)])
    assert.equal((await previousTaskComputeSource(pool, scope))?.runId, sibling, 'the Task-wide lookup has a newer eligible source')
    await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [next, prior])
    assert.equal((await previousTaskComputeSource(pool, scope))?.runId, prior, 'legacy continuation keeps its exact predecessor')
    await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=ANY($1::uuid[])', [[prior, next], originalThread])
    assert.equal((await previousTaskComputeSource(pool, scope))?.runId, prior, 'newer sibling cannot supply a durable continuation archive')
    await assert.rejects(recordSponsoredTaskAllocation(pool, f.actor, next, { operationId, leaseId: randomUUID() }, instanceId), { status: 409 })
    const machine = async (runId: string) => (await pool.query('SELECT "sandboxId","operationId",lifecycle FROM thread_machines WHERE "runId"=$1', [runId])).rows[0]
    await pool.query("UPDATE agent_runs SET status='waiting_input' WHERE id=$1", [prior])
    await assert.rejects(recordSponsoredTaskAllocation(pool, f.actor, next, { operationId, leaseId }, instanceId), { status: 409 })
    assert.equal((await machine(prior)).sandboxId, instanceId)
    await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [prior])
    await recordSponsoredTaskAllocation(pool, f.actor, next, { operationId, leaseId }, instanceId)
    assert.equal((await machine(next)).sandboxId, instanceId)
    assert.deepEqual(await machine(prior), { sandboxId: null, operationId: priorOperationId, lifecycle: { portableWorkspaceCapture: 'ready' } })
  })

  await t.test('forks and side threads admit their own machine and preserve idempotent placement after a flag change', async () => {
    const f = await fixture('provider-thread-children')
    await threadMachineAction(pool, f.actor, f.runId, 'end')
    const { moveThread } = await import('../lib/thread-lifecycle-owner')
    const { spawnThread, ThreadSpawnConflictError } = await import('../lib/thread-lifecycle')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const user = { id: f.actor.userId, [tokenWorkspace]: f.actor.workspaceId }
    const messageId = randomUUID()
    await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'Keep this branch point')`,
      [messageId, f.runId, f.actor.userId])
    const opts = { relation: 'fork' as const, mode: 'full' as const, fromMessageId: messageId, idempotencyKey: randomUUID() }
    const fork = await spawnThread(user, f.runId, opts)
    assert.ok(fork)
    assert.equal(fork.parentRunId, f.runId)
    assert.equal(fork.agentDefinition.taskCompute.provider, 'e2b')
    const { rows: [machine] } = await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [fork.id])
    assert.equal(machine?.state, 'running')
    assert.ok(machine?.sandboxId)
    const { rows: [copied] } = await pool.query('SELECT text FROM run_messages WHERE "runId"=$1', [fork.id])
    assert.equal(copied?.text, 'Keep this branch point')
    assert.ok(launchPlacements.has(fork.id), 'a device-backed fork must start its bound cloud machine')

    Object.assign(process.env, { NODE_ENV: 'test', MIKKA_FLAG_OVERRIDES: JSON.stringify({ 'mikka-task-provider': 'cloudflare' }), MIKKA_CLOUDFLARE_TASKS_DISABLED: '1' })
    const replay = await spawnThread(user, f.runId, opts)
    assert.equal(replay?.id, fork.id)
    assert.equal(replay?.agentDefinition.taskCompute.provider, 'e2b')
    await assert.rejects(spawnThread(user, f.runId, { ...opts, mode: 'summary' }), ThreadSpawnConflictError)
    await assert.rejects(spawnThread(user, f.runId, { relation: 'side', fromMessageId: messageId }),
      { status: 503, message: 'Cloudflare coding task unavailable. Retry the run.' })
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "parentRunId"=$1 AND "threadRelation"=$2', [f.runId, 'side'])).rowCount, 0)
    process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-task-provider': 'e2b' })
    await threadMachineAction(pool, f.actor, fork.id, 'end')
    const side = await spawnThread(user, f.runId, { relation: 'side', fromMessageId: messageId })
    assert.ok(side)
    assert.equal(side.sourceMessageId, messageId)
    assert.equal(side.agentDefinition.taskCompute.provider, 'e2b')
    assert.ok(launchPlacements.has(side.id))
    const source = await row(f.runId)
    assert.deepEqual(source.agentDefinition.taskCompute, f.admitted.agentDefinition.taskCompute)

    assert.equal(await moveThread(user, f.runId, { deviceId: f.localDeviceId }), true)
    assert.equal((await spawnThread(user, f.runId, opts))?.id, fork.id)
    const localFork = await spawnThread(user, f.runId, { relation: 'fork', mode: 'summary' })
    assert.equal(localFork?.deviceId, f.localDeviceId)
    assert.equal(localFork?.agentDefinition.executionIdentity.billingAccount.runtime.kind, 'local_device')
    assert.equal(localFork?.agentDefinition.taskCompute, undefined)
    assert.deepEqual((await row(f.runId)).agentDefinition.taskCompute, f.admitted.agentDefinition.taskCompute)

    const { latestTaskRun } = await import('../lib/thread-dispatch')
    await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now() WHERE id=$1`, [side.id])
    await complete(f.actor, side.id)
    const retries = await children(side.id)
    assert.equal(retries.length, 1)
    const [retry] = retries
    assert.ok(retry.thread_id)
    assert.equal(retry.thread_id, (await row(side.id)).thread_id)
    assert.notEqual(retry.thread_id, source.thread_id)
    assert.equal(retry.parentRunId, null)
    assert.equal(retry.threadRelation, 'side')
    assert.equal((await latestTaskRun(pool, f.actor.userId, f.issueId))?.id, f.runId)
  })

  await t.test('a fork from an earlier attempt launches on the latest cloud binding with the selected model', async () => {
    const f = await fixture('moved-thread-child')
    await threadMachineAction(pool, f.actor, f.runId, 'end')
    const { moveThread } = await import('../lib/thread-lifecycle-owner')
    const { spawnThread } = await import('../lib/thread-lifecycle')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const user = { id: f.actor.userId, [tokenWorkspace]: f.actor.workspaceId }
    assert.equal(await moveThread(user, f.runId, { deviceId: f.localDeviceId }), true)
    const local = await row(f.runId)
    const latest = await seedRun(pool, { ...f.actor, threadId: local.thread_id, retryOf: f.runId, botId: f.botId, issueId: f.issueId,
      agentId: local.agentId, deviceId: local.deviceId, deviceRepoId: local.deviceRepoId })
    assert.equal(await moveThread(user, f.runId, { deviceId: 'cloud' }), true)
    const input = { relation: 'fork' as const, idempotencyKey: randomUUID() }
    const fork = await spawnThread(user, f.runId, input)
    assert.ok(fork)
    assert.equal(fork.parentRunId, f.runId)
    assert.equal(fork.agentDefinition.apiKey.keyId, f.first.id)
    assert.ok(launchPlacements.has(fork.id))

    await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1', [latest])
    assert.equal((await spawnThread(user, f.runId, input))?.id, fork.id)
    await assert.rejects(spawnThread(user, f.runId, { relation: 'side', fromMessageId: await threadBranchMessage(pool, user.id, f.runId) }), { status: 409, message: 'Cloud thread authority unavailable' })
  })

  await t.test('owner cloud Fork never replaces a busy Factory task and admits an idle sibling through the same Factory', async nested => {
    const { dispatchComputerTask } = await import('../workflows/coordinator/steps')
    const { forkThread } = await import('../lib/thread-continue')
    const f = await fixture('owner-factory-cloud-fork', true)
    await threadMachineAction(pool, f.actor, f.runId, 'end')
    assert.ok(f.remote, 'the cloud fixture owns a repository')
    const source = await dispatchComputerTask(f.actor.userId, {
      botId: f.botId, issueId: f.issueId, harness: 'claude_code', model: f.admitted.agentDefinition.apiKey.model,
      apiKeyId: f.first.id, repo: f.remote, readOnly: true, note: 'Inspect the fixture.',
    }, 'owner-start:' + randomUUID())
    const sourceRunId = 'runId' in source ? source.runId : undefined
    const sourceError = 'error' in source ? source.error : undefined
    assert.ok(!sourceError && typeof sourceRunId === 'string', JSON.stringify(source))
    const factory = async (runId: string) => (await pool.query(
      'SELECT t.id,t.status,t.revision,t."attemptId" FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2',
      [runId, f.actor.userId],
    )).rows[0]
    const original = await factory(sourceRunId)
    assert.equal(original?.status, 'running')
    await pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)', [
      randomUUID(), sourceRunId, JSON.stringify({ type: 'text-delta', id: 'source', delta: 'Existing cloud task.' }),
    ])
    const request = { runId: sourceRunId, itemId: 'text:source', mode: 'full' as const, text: 'Explore a parallel idea.', requestId: randomUUID() }
    const snapshot = async () => (await pool.query(
      `SELECT (SELECT count(*) FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2) AS runs,
        (SELECT count(*) FROM threads WHERE owner_id=$1 AND issue_id=$2) AS threads,
        (SELECT count(*) FROM factory_tasks WHERE "userId"=$1 AND "issueId"=$2) AS tasks,
        (SELECT count(*) FROM coordinator_events WHERE "userId"=$1 AND "issueId"=$2) AS events`,
      [f.actor.userId, f.issueId],
    )).rows[0]
    const machine = async (runId: string) => (await pool.query(
      'SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3',
      [runId, f.actor.userId, f.actor.workspaceId],
    )).rows[0]

    await nested.test('busy refusal is read-only for the original run, machine and Factory, without queueing a branch', async () => {
      const counts = await snapshot()
      const before = await row(sourceRunId)
      const sourceMachine = await machine(sourceRunId)
      assert.ok(sourceMachine.sandboxId)
      const lifecycleCount = lifecycleStarts.length
      await assert.rejects(forkThread(f.actor.userId, f.actor.workspaceId, request), { code: 'threadWorking' })
      assert.deepEqual(await snapshot(), counts)
      assert.deepEqual(await row(sourceRunId), before)
      assert.deepEqual(await machine(sourceRunId), sourceMachine)
      assert.deepEqual(await factory(sourceRunId), original)
      assert.equal(lifecycleStarts.length, lifecycleCount)
    })

    // End the old compute explicitly in this fixture, then retry the same
    // request. The earlier busy response did not reserve or consume it.
    await threadMachineAction(pool, f.actor, sourceRunId, 'end')
    const idle = await factory(sourceRunId)
    const sourceBefore = await row(sourceRunId)
    await nested.test('same requested Fork gets one independent durable Thread, Factory receipt and machine', async () => {
      const receipt = await forkThread(f.actor.userId, f.actor.workspaceId, request)
      const child = await row(receipt.runId)
      assert.equal(receipt.replacedThreadId, null)
      assert.equal(child.thread_id, receipt.threadId)
      assert.equal(child.botId, f.botId)
      assert.equal(child.parentRunId, sourceRunId)
      assert.equal(child.threadRelation, 'fork')
      assert.notEqual(child.thread_id, sourceBefore.thread_id)
      const own = await factory(receipt.runId)
      assert.ok(own && own.id !== idle.id)
      assert.equal(own.status, 'running')
      assert.ok((await machine(receipt.runId)).sandboxId)
      assert.deepEqual(await factory(sourceRunId), idle)
      assert.deepEqual(await row(sourceRunId), sourceBefore)
      // Release only the new machine before the next independent attempt.
      await threadMachineAction(pool, f.actor, receipt.runId, 'end')
    })

    await nested.test('a genuine provider startup failure retires only the still-unclaimed Fork', async () => {
      const create = threadMachineProvider.create
      const { conversationDirectory } = await import('../lib/conversation-directory')
      const page = () => conversationDirectory(pool, f.actor.userId, f.actor.workspaceId, { botId: f.botId })
      const existing = await page()
      assert.ok(existing.items.some(thread => thread.issueId === f.issueId && thread.id === sourceRunId))
      const rejected = { ...request, requestId: randomUUID() }
      let childRunId: string | undefined
      threadMachineProvider.create = async (_template, _operationId, metadata) => {
        childRunId = metadata.runId
        throw new Error('Fixture cloud startup refused')
      }
      try {
        await assert.rejects(forkThread(f.actor.userId, f.actor.workspaceId, rejected))
      } finally {
        threadMachineProvider.create = create
      }
      assert.ok(childRunId && childRunId !== sourceRunId)
      const child = await row(childRunId)
      assert.equal(child.parentRunId, sourceRunId)
      assert.equal(child.status, 'failed')
      assert.ok(child.deletedAt)
      assert.equal((await machine(childRunId)).state, 'ended')
      assert.notEqual((await factory(childRunId)).status, 'running')
      assert.deepEqual(await page(), existing, 'the visible Bot task still opens its prior execution')
      const counts = await snapshot()
      await assert.rejects(forkThread(f.actor.userId, f.actor.workspaceId, rejected))
      assert.deepEqual(await snapshot(), counts, 'retry cannot publish or queue a second rejected Fork')
      assert.deepEqual(await row(sourceRunId), sourceBefore)
      assert.deepEqual(await factory(sourceRunId), idle)
    })
    assert.equal(networkAttempts, 0)
  })

  await t.test('continuing the original Thread keeps its own parked machine, not the newer Fork of the same Task', async () => {
    const { dispatchComputerTask } = await import('../workflows/coordinator/steps')
    const { forkThread, sendThreadMessage } = await import('../lib/thread-continue')
    const f = await fixture('owner-fork-machine-lineage', true)
    assert.ok(f.remote)
    await threadMachineAction(pool, f.actor, f.runId, 'end')
    const admitted = await dispatchComputerTask(f.actor.userId, {
      botId: f.botId, issueId: f.issueId, harness: 'claude_code', model: f.admitted.agentDefinition.apiKey.model,
      apiKeyId: f.first.id, repo: f.remote, readOnly: true, note: 'Original work.',
    }, 'original:' + randomUUID())
    const original = 'error' in admitted && admitted.error ? undefined : 'runId' in admitted ? admitted.runId : undefined
    assert.ok(original, JSON.stringify(admitted))
    const machine = async (runId: string) => (await pool.query(
      'SELECT state,"sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3',
      [runId, f.actor.userId, f.actor.workspaceId],
    )).rows[0]
    const factory = async (runId: string) => (await pool.query(
      'SELECT t.id,t.status,t.revision FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2',
      [runId, f.actor.userId],
    )).rows[0]
    const parkAfterExit = async (runId: string) => {
      await pool.query(`UPDATE agent_runs SET status='succeeded',report='{"safePoint":{"session":"exited"}}',
        "leaseExpiresAt"=NULL,"finishedAt"=now() WHERE id=$1 AND "userId"=$2`, [runId, f.actor.userId])
      await machines.park(f.actor, runId)
      const parked = await machine(runId)
      assert.equal(parked.state, 'paused')
      assert.ok(parked.sandboxId)
      return parked
    }
    await pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3)', [
      randomUUID(), original, JSON.stringify({ type: 'text-delta', id: 'source', delta: 'Finish the original work.' }),
    ])
    const originalMachine = await parkAfterExit(original)
    const branched = await forkThread(f.actor.userId, f.actor.workspaceId, {
      runId: original, itemId: 'text:source', mode: 'full', text: 'Explore a different idea.', requestId: randomUUID(),
    })
    const siblingMachine = await parkAfterExit(branched.runId)
    assert.notEqual(branched.threadId, (await row(original)).thread_id)
    assert.notEqual(siblingMachine.sandboxId, originalMachine.sandboxId)
    const siblingFactory = await factory(branched.runId)
    assert.notEqual(siblingFactory.id, (await factory(original)).id)
    const continuation = await sendThreadMessage(f.actor.userId, original, 'Continue the original work.', 'user', randomUUID())
    assert.equal(continuation.continued, true)
    const next = await row(continuation.runId)
    assert.equal(next.thread_id, (await row(original)).thread_id)
    assert.equal(next.continuesRunId, original)
    assert.equal((await factory(next.id)).id, (await factory(original)).id)
    const continuedMachine = await machine(next.id)
    assert.notEqual(continuedMachine.sandboxId, siblingMachine.sandboxId, 'no newer sibling sandbox can be adopted')
    assert.equal(continuedMachine.sandboxId, originalMachine.sandboxId)
    assert.equal(continuedMachine.deviceId, originalMachine.deviceId)
    assert.deepEqual(await machine(branched.runId), siblingMachine)
    assert.deepEqual(await factory(branched.runId), siblingFactory)
  })

  await t.test('new cloud task SKUs honor the effective plan on both providers', async () => {
    const f = await fixture('provider-plan-geometry')
    const { rows: [target] } = await pool.query<{ agentId: string; deviceId: string }>(`SELECT a.id AS "agentId",a."deviceId"
      FROM bot_cloud_runtimes r JOIN agents a ON a.id=r."agentId" WHERE r."botId"=$1 AND r.harness='claude_code'`, [f.botId])
    const repository = await ensureDeviceRepository(f.actor.userId, target.deviceId, f.remote!)
    Object.assign(process.env, { NODE_ENV: 'test', MIKKA_TASK_MACHINE_BRIDGE_TOKEN: 'synthetic-plan-fixture',
      MIKKA_TASK_MACHINE_PLAN_LIMITS: JSON.stringify({ free: { vcpu: 1, ramGib: 4 }, enterprise: { vcpu: 2, ramGib: 8 } }) })
    const queueFor = async (provider: 'e2b' | 'cloudflare') => {
      process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-task-provider': provider })
      const { runId } = await queueFactoryCloudRun(pool, f.actor, { botId: f.botId, issueId: f.issueId,
        agentId: target.agentId, deviceRepoId: repository.id, title: 'Plan admission', body: '', readOnly: true,
        model: 'fixture-claude-a', apiKeyId: f.first.id })
      return (await row(runId)).agentDefinition.taskCompute
    }
    delete process.env.MIKKA_CLOUD_TEMPLATE_MODELS
    await assert.rejects(queueFor('e2b'), { status: 503, message: 'E2B coding task unavailable. Retry the run.' })
    const additiveTemplates = {
      desktop: process.env.E2B_BYO_COMPUTER_TEMPLATE,
      claude: process.env.E2B_CLAUDE_TEMPLATE,
      codex: process.env.E2B_CODEX_TEMPLATE,
    }
    process.env.MIKKA_CLOUD_TEMPLATE_MODELS = JSON.stringify({
      version: 1, workerSha: process.env.MIKKA_CLOUD_WORKER_SHA, templates: Object.fromEntries(
        ['desktop', 'claude', 'codex'].map(kind => [kind, {
          templateId: additiveTemplates[kind as keyof typeof additiveTemplates], baseTemplate: kind, preinstalled: true, models: [],
        }])),
      machineVariants: [
        ...['desktop', 'claude', 'codex'].map(kind => ({
          kind, templateId: additiveTemplates[kind as keyof typeof additiveTemplates], size: 'medium', cpuCount: 2, memoryMB: 8192,
        })),
        { kind: 'claude', templateId: 'fixture-claude-small', size: 'small', cpuCount: 1, memoryMB: 4096 },
      ],
    })
    process.env.MIKKA_TASK_MACHINE_PLAN_LIMITS = JSON.stringify({ free: null, enterprise: { vcpu: 2, ramGib: 8 } })
    await assert.rejects(queueFor('e2b'), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })
    await assert.rejects(queueFor('cloudflare'), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })
    process.env.MIKKA_TASK_MACHINE_PLAN_LIMITS = JSON.stringify({ free: { vcpu: 1, ramGib: 4 }, enterprise: { vcpu: 2, ramGib: 8 } })
    assert.deepEqual(await queueFor('e2b'), { provider: 'e2b', size: 'small', requireVerifiedHardware: true })
    assert.deepEqual(await queueFor('cloudflare'), { provider: 'cloudflare', size: 'standard-1' })
    await workspacePool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'enterprise','license')`, [f.actor.workspaceId])
    assert.deepEqual(await queueFor('e2b'), { provider: 'e2b', size: 'medium', requireVerifiedHardware: true })
    assert.deepEqual(await queueFor('cloudflare'), { provider: 'cloudflare', size: 'standard-3' })
    process.env.MIKKA_TASK_MACHINE_PLAN_LIMITS = JSON.stringify({ enterprise: { vcpu: 0.5, ramGib: 4 } })
    await assert.rejects(queueFor('e2b'), { status: 409, message: 'Task machine size is unavailable on this workspace plan.' })
  })

  for (const change of ['environment', 'repository'] as const) await t.test(`${change} withdrawal preserves terminal completion and stops provider recovery before runtime preparation, including replay`, async () => {
    const f = await fixture(`provider-cloud-resource-${change}`, true)
    const { issueRunToken } = await import('../lib/mcp/worker')
    await issueRunToken({ id: f.runId, userId: f.actor.userId })
    const tokens = async () => (await pool.query('SELECT id,"revokedAt" FROM run_tokens WHERE "runId"=$1 ORDER BY id', [f.runId])).rows
    const beforeTokens = await tokens()
    assert.equal(beforeTokens.length, 1); assert.equal(beforeTokens[0].revokedAt, null)
    const beforeMachineIds = (await pool.query('SELECT "runId" FROM thread_machines WHERE "ownerId"=$1 ORDER BY "runId"', [f.actor.userId])).rows
    const beforeParent = await parentSnapshot(f.actor), beforeLaunches = lifecycleStarts.length, beforePlacements = launchPlacements.size
    if (change === 'environment') {
      await resources.saveEnvironment(f.actor.userId, { workspaceId: f.actor.workspaceId, ...f.environment!, name: 'Changed after the source started',
        configuration: { ...f.environmentConfiguration, variables: { FALLBACK_MODE: 'updated' } } })
    } else {
      await resources.saveWorkspaceRepositoryPolicy(f.actor.userId, { workspaceId: f.actor.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
    }
    // Call through to the real preparation entry point if reached. A count
    // supplements the real Run/token/VM rows below; it cannot fake admission.
    const dispatchRuntime = await import('../lib/computer/dispatch-runtime')
    let preparationCalls = 0
    const observed = mock.module(new URL('../lib/computer/dispatch-runtime.ts', import.meta.url).href, { namedExports: {
      ...dispatchRuntime,
      prepareBotCloudTaskRuntime: async (...args: Parameters<typeof dispatchRuntime.prepareBotCloudTaskRuntime>) => {
        preparationCalls++
        return dispatchRuntime.prepareBotCloudTaskRuntime(...args)
      },
    } })
    try {
      await complete(f.actor, f.runId)
      const original = await row(f.runId)
      assert.equal(original.status, 'failed'); assert.equal(original.stopReason, 'provider_failure')
      assert.ok(original.finishedAt)
      assert.deepEqual(original.report.providerFailure, { kind: 'balance', retryable: false, status: 402, code: 'payment_required' })
      assert.deepEqual(original.agentDefinition, f.admitted.agentDefinition)
      assert.equal(original.report.modelFallback.state, 'stopped')
      assert.deepEqual(original.report.modelFallback.reasons, [{ choice: original.report.modelFallback.from,
        reason: change === 'environment' ? 'projectEnvironmentUnavailable' : 'projectRepositoryDenied' }])
      assert.deepEqual(await children(f.runId), [])
      const revoked = await tokens()
      assert.deepEqual(revoked.map(token => token.id), beforeTokens.map(token => token.id))
      assert.ok(revoked.every(token => token.revokedAt), 'the original completion still revokes its worker tokens')
      const events = (await pool.query('SELECT * FROM coordinator_events WHERE "runId"=$1 ORDER BY id', [f.runId])).rows
      assert.ok(events.some(event => event.payload.modelFallback?.state === 'stopped'))
      assert.equal(preparationCalls, 0)
      await complete(f.actor, f.runId)
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
      assert.deepEqual(await row(f.runId), original, 'a replay cannot replace the terminal report or its stopped recovery receipt')
      assert.deepEqual(await tokens(), revoked)
      assert.deepEqual((await pool.query('SELECT * FROM coordinator_events WHERE "runId"=$1 ORDER BY id', [f.runId])).rows, events)
      assert.deepEqual(await children(f.runId), [])
      assert.deepEqual((await pool.query('SELECT "runId" FROM thread_machines WHERE "ownerId"=$1 ORDER BY "runId"', [f.actor.userId])).rows, beforeMachineIds)
      assert.deepEqual(await parentSnapshot(f.actor), beforeParent)
      assert.equal(lifecycleStarts.length, beforeLaunches); assert.equal(launchPlacements.size, beforePlacements)
      assert.equal(preparationCalls, 0, 'stopped recovery does not select or prepare another runtime on replay')
      assert.equal(networkAttempts, 0)
    } finally { observed.restore() }
  })

  for (const change of ['environment', 'repository'] as const) await t.test(`${change} withdrawal after a committed switch refuses replay, handoff and direct machine wake without changing history`, async () => {
    const f = await fixture(`provider-cloud-late-resource-${change}`, true)
    const { issueRunToken } = await import('../lib/mcp/worker')
    await issueRunToken({ id: f.runId, userId: f.actor.userId })
    await complete(f.actor, f.runId)
    const [child] = await children(f.runId), original = await row(f.runId)
    assert.ok(child)
    assert.equal(original.report.modelFallback.state, 'switched')
    assert.equal(original.report.modelFallback.retryRunId, child.id)
    assert.equal(child.status, 'queued')
    assert.deepEqual(child.agentDefinition.projectExecution, f.admitted.agentDefinition.projectExecution)
    const continuation = await recoverProviderFailure(pool, f.actor.userId, f.runId)
    assert.ok(continuation)
    const snapshot = async () => ({
      runs: (await pool.query('SELECT * FROM agent_runs WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      machines: (await pool.query('SELECT * FROM thread_machines WHERE "ownerId"=$1 ORDER BY "runId"', [f.actor.userId])).rows,
      tokens: (await pool.query('SELECT id,"runId","revokedAt" FROM run_tokens WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      devices: (await pool.query('SELECT id,"boundDeviceId","revokedAt","lastUsedAt" FROM device_tokens WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      events: (await pool.query('SELECT * FROM coordinator_events WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      parent: await parentSnapshot(f.actor),
    })
    const before = await snapshot(), beforeLaunches = lifecycleStarts.length, beforePlacements = launchPlacements.size
    assert.equal(before.tokens.length, 1); assert.ok(before.tokens[0].revokedAt)
    // Completion already performs the ordinary immediate launch when the
    // durable lifecycle is disabled. Revocation must preserve that committed
    // machine as well as refuse every subsequent launch or custody change.
    assert.equal(before.machines.filter(machine => machine.runId === child.id).length, 1)
    if (change === 'environment') {
      await resources.saveEnvironment(f.actor.userId, { workspaceId: f.actor.workspaceId, ...f.environment!, name: 'Changed before durable handoff',
        configuration: { ...f.environmentConfiguration, variables: { FALLBACK_MODE: 'updated' } } })
    } else {
      await resources.saveWorkspaceRepositoryPolicy(f.actor.userId, { workspaceId: f.actor.workspaceId, revision: 0, mode: 'restricted', repositoryKeys: [] })
    }
    const code = change === 'environment' ? 'projectEnvironmentUnavailable' : 'projectRepositoryDenied'
    const refused = (error: unknown) => error instanceof Error && 'code' in error && error.code === code
    // These observations call through: any mistaken custody/VM operation is
    // real and is also caught by the persisted snapshots below.
    const realPark = factoryAutomaticRuntime.park, realStart = factoryAutomaticRuntime.start, realConnect = threadMachineProvider.connect
    const park = mock.method(factoryAutomaticRuntime, 'park', (...args: Parameters<typeof realPark>) => realPark(...args))
    const start = mock.method(factoryAutomaticRuntime, 'start', (...args: Parameters<typeof realStart>) => realStart(...args))
    const connect = mock.method(threadMachineProvider, 'connect', (...args: Parameters<typeof realConnect>) => realConnect(...args))
    try {
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
      await launchProviderContinuation(f.actor.userId, continuation)
      assert.equal(await handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), false)
      assert.equal(park.mock.callCount(), 0); assert.equal(start.mock.callCount(), 0)
      await assert.rejects(ensureThreadMachine(pool, f.actor, child.id), refused)
      const { startThreadMachine } = await import('../lib/run-leases')
      assert.deepEqual(await startThreadMachine(f.actor, child.id), { state: 'unavailable', reason: 'project_resources' })
      // Resume/refresh call ensure directly rather than startThreadMachine.
      // The already retained source must not connect or change its timer.
      for (const action of ['resume', 'refresh_runtime'] as const)
        await assert.rejects(threadMachineAction(pool, f.actor, f.runId, action), refused)
      assert.equal(connect.mock.callCount(), 0)
      await assert.rejects(ensureThreadMachine(pool, { ...f.actor, userId: 'foreign' }, child.id),
        error => error instanceof Error && 'status' in error && error.status === 404 && error.message === 'Thread unavailable')
      await assert.rejects(ensureThreadMachine(pool, f.actor, randomUUID()),
        error => error instanceof Error && 'status' in error && error.status === 404 && error.message === 'Thread unavailable')
      assert.deepEqual(await snapshot(), before, 'resource refusal preserves both historical Run rows, the receipt, tokens and VM custody')
      assert.equal(lifecycleStarts.length, beforeLaunches); assert.equal(launchPlacements.size, beforePlacements)
      assert.equal(networkAttempts, 0)
    } finally { park.mock.restore(); start.mock.restore(); connect.mock.restore() }
  })

  for (const operation of ['wake', 'handoff'] as const) await t.test(`${operation} rechecks an APP placement change after resource preflight without timer, park or token effects`, async () => {
    const f = await fixture(`provider-cloud-placement-${operation}`, true)
    await complete(f.actor, f.runId)
    const [child] = await children(f.runId)
    assert.ok(child)
    const changed = await ensureDeviceRepository(f.actor.userId, child.deviceId,
      `https://github.com/mikka-ci/unbound-placement-${randomUUID()}.git`)
    // Completion has already launched the committed child. An overdue timer
    // on that actual machine makes an unintended finally write observable.
    assert.equal((await pool.query(`UPDATE thread_machines SET "lifecycleAt"=now()-interval '1 hour'
      WHERE "runId"=$1 AND "workspaceId"=$2 AND "ownerId"=$3`,
    [child.id, f.actor.workspaceId, f.actor.userId])).rowCount, 1)
    const snapshot = async () => ({
      runs: (await pool.query('SELECT * FROM agent_runs WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      machines: (await pool.query('SELECT * FROM thread_machines WHERE "ownerId"=$1 ORDER BY "runId"', [f.actor.userId])).rows,
      tokens: (await pool.query('SELECT * FROM device_tokens WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      events: (await pool.query('SELECT * FROM coordinator_events WHERE "userId"=$1 ORDER BY id', [f.actor.userId])).rows,
      parent: await parentSnapshot(f.actor),
    })
    let enter!: () => void, release!: () => void, intercepted = false
    const entered = new Promise<void>(resolve => { enter = resolve })
    const proceed = new Promise<void>(resolve => { release = resolve })
    const barrierPool = {
      query: async (sql: string, values: unknown[]) => {
        const result = await pool.query(sql, values)
        if (!intercepted && sql.startsWith('SELECT repo."repoPath",repo."remoteUrl",device.kind,agent.harness FROM device_repos repo')) {
          assert.deepEqual(values, [child.deviceRepoId, f.actor.userId, child.deviceId, child.agentId])
          intercepted = true
          enter()
          await proceed
        }
        return result
      },
      connect: () => pool.connect(),
    } as unknown as import('pg').Pool
    const realPark = factoryAutomaticRuntime.park, realStart = factoryAutomaticRuntime.start, realConnect = threadMachineProvider.connect
    const park = mock.method(factoryAutomaticRuntime, 'park', (...args: Parameters<typeof realPark>) => realPark(...args))
    const start = mock.method(factoryAutomaticRuntime, 'start', (...args: Parameters<typeof realStart>) => realStart(...args))
    const connect = mock.method(threadMachineProvider, 'connect', (...args: Parameters<typeof realConnect>) => realConnect(...args))
    const beforeLaunches = lifecycleStarts.length, beforePlacements = launchPlacements.size
    const execution = operation === 'wake'
      ? ensureThreadMachine(barrierPool, f.actor, child.id)
      : handoffFactoryCloudStage(barrierPool, f.actor, f.runId, child.id, true)
    try {
      await Promise.race([entered, execution.then(() => assert.fail('resource preflight must reach the controlled barrier'))])
      assert.equal((await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1', [child.id, changed.id])).rowCount, 1)
      const before = await snapshot()
      release()
      if (operation === 'wake') await assert.rejects(execution, { code: 'projectRepositoryDenied' })
      else assert.equal(await execution, false)
      assert.deepEqual(await snapshot(), before, 'only the explicit concurrent placement edit may persist')
      assert.equal(park.mock.callCount(), 0); assert.equal(start.mock.callCount(), 0); assert.equal(connect.mock.callCount(), 0)
      assert.equal(lifecycleStarts.length, beforeLaunches); assert.equal(launchPlacements.size, beforePlacements)
      assert.equal(networkAttempts, 0)
    } finally {
      release()
      await execution.catch(() => undefined)
      park.mock.restore(); start.mock.restore(); connect.mock.restore()
    }
  })

  await t.test('402 with only the other Agent\'s model left stops with a coded reason: no Codex container, parent unchanged', async () => {
    const f = await fixture('provider-cloud-other-agent', false, true)
    const beforeParent = await parentSnapshot(f.actor)
    await complete(f.actor, f.runId)
    const original = await row(f.runId)
    assert.deepEqual(await children(f.runId), [], 'a Claude Code thread is never continued on Codex')
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.deepEqual(original.report.modelFallback.reasons.map((entry: { choice: { harness: string; model: string }; reason: string }) => [entry.choice.harness, entry.choice.model, entry.reason]),
      [['claude_code', 'fixture-claude-a', 'balance']])
    assert.equal(lifecycleStarts.filter(item => item.previousRunId === f.runId).length, 0, 'no handoff is started')
    assert.deepEqual(await runtime(f.botId, 'codex'), f.priorTarget, 'the Codex runtime is untouched')
    assert.deepEqual(await parentSnapshot(f.actor), beforeParent)
    assert.equal(networkAttempts, 0)
  })

  await t.test('402 moves to the same Agent\'s next model on the task\'s retained machine while its sleeping parent stays unchanged', async () => {
    const f = await fixture('provider-cloud-sleeping')
    const beforeParent = await parentSnapshot(f.actor)
    const originalMachine = (await pool.query('SELECT "sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0]
    await complete(f.actor, f.runId)
    const original = await row(f.runId), [queuedChild, ...extra] = await children(f.runId)
    let child = queuedChild
    assert.ok(child, 'real completion and queue must create the cloud continuation')
    assert.equal(extra.length, 0)
    assert.equal(original.report.modelFallback.state, 'switched')
    assert.equal(original.report.modelFallback.retryRunId, child.id)
    assert.deepEqual(original.agentDefinition, f.admitted.agentDefinition, 'the failed run retains its frozen snapshot')
    assert.equal(child.agentDefinition.harness, 'claude_code', 'the thread keeps its Agent')
    assert.deepEqual(child.agentDefinition.apiKey, { keyId: f.second.id, model: 'fixture-claude-b' })
    assert.equal(child.agentDefinition.readOnly, true)
    assert.equal(child.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(child.agentDefinition.modelDispatch.location, 'cloud')
    assert.equal(providerContinuationMatches(original, child), true)
    for (const field of ['userId', 'botId', 'issueId', 'attempt', 'kind', 'baseBranch']) assert.equal(child[field], original[field], field)
    for (const field of ['requester', 'botId', 'botOwner', 'executionPrincipal', 'workspaceId', 'outputOwner', 'personalResourcePolicy'])
      assert.deepEqual(child.agentDefinition.executionIdentity[field], original.agentDefinition.executionIdentity[field], field)
    assert.deepEqual(child.agentDefinition.executionIdentity.billingAccount.runtime, original.agentDefinition.executionIdentity.billingAccount.runtime)
    assert.equal(child.agentDefinition.executionIdentity.billingAccount.runtime.kind, 'e2b')
    assert.equal(child.agentDefinition.executionIdentity.billingAccount.model.ownerId, f.actor.userId)
    assert.equal(child.status, 'queued')
    assert.equal(launchPlacements.has(child.id), false, 'the completed worker request only commits a durable handoff')
    assert.deepEqual(lifecycleStarts.filter(item => item.runId === child.id), [{ actor: f.actor, previousRunId: f.runId, runId: child.id, providerContinuation: true }])
    assert.equal(await handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), true)
    child = await row(child.id)

    const moved = await runtime(f.botId, 'claude_code')
    assert.deepEqual(moved, f.priorTarget, 'sleeping parent execution identities stay unchanged')
    assert.deepEqual(await parentSnapshot(f.actor), beforeParent, 'no parent VM state, lease, heartbeat or capabilities change')
    assert.equal(launchPlacements.has(child.id), false, 'the same Agent keeps the task\'s machine: no new one is created')
    const machine = (await pool.query(`SELECT m."ownerId",m."workspaceId",m."botId",m."issueId",m."deviceId",m."repoId",m.state,m."sandboxId",d.kind
      FROM thread_machines m JOIN devices d ON d.id=m."deviceId" WHERE m."runId"=$1`, [child.id])).rows[0]
    assert.deepEqual([machine.ownerId, machine.workspaceId, machine.botId, machine.issueId, machine.state, machine.kind],
      [f.actor.userId, f.actor.workspaceId, f.botId, f.issueId, 'running', 'cloud'])
    assert.equal(machine.sandboxId, originalMachine.sandboxId, 'the retained VM carries the next model')
    assert.equal(machine.deviceId, originalMachine.deviceId)
    assert.equal(child.deviceId, machine.deviceId)
    assert.equal(child.deviceRepoId, machine.repoId)
    assert.notEqual(child.deviceId, moved.deviceId, 'a task uses its own machine, not its parent\'s')
    assert.notEqual(child.deviceId, f.localDeviceId)
    assert.equal(lifecycleStarts.filter(item => item.runId === child.id).length, 1, 'handoff does not start a second lifecycle')
    assert.equal(networkAttempts, 0)
  })

  await t.test('device-fenced completion hands the retained VM to a host after its old token is revoked', async () => {
    // B is Codex here, so the only same-Agent continuation is the healthy key added below.
    const f = await fixture('provider-cloud-device-fence', false, true)
    // Preset providers have one key per owner. Use a distinct provider so this
    // cannot refresh/replace the failed source or erase its health evidence.
    const healthy = await keys.addApiKey(pool, f.actor.userId, { provider: 'deepseek', apiKey: `fixture-${randomUUID()}` },
      { fetch: (async () => Response.json({ data: [{ id: 'fixture-claude-retained' }] })) as typeof fetch })
    await order.changeOrder(pool, f.scope, { kind: 'add', entries: [
      { harness: 'claude_code', model: 'fixture-claude-retained', source: { kind: 'api_key', keyId: healthy.id } },
    ] })
    const entries = (await order.readOrder(pool, f.scope)).entries
    const firstEntry = entries.find(entry => entry.harness === 'claude_code' && entry.model === 'fixture-claude-a' && entry.source.kind === 'api_key' && entry.source.keyId === f.first.id)
    const healthyEntry = entries.find(entry => entry.harness === 'claude_code' && entry.model === 'fixture-claude-retained' && entry.source.kind === 'api_key' && entry.source.keyId === healthy.id)
    assert.ok(firstEntry && healthyEntry)
    assert.notEqual(f.first.id, healthy.id)
    const promoted = new Set([firstEntry.id, healthyEntry.id])
    await order.changeOrder(pool, f.scope, { kind: 'reorder', ids: [
      firstEntry.id, healthyEntry.id, ...entries.filter(entry => !promoted.has(entry.id)).map(entry => entry.id),
    ] })
    const originalMachine = (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [f.runId])).rows[0]
    const token = (await pool.query('SELECT id FROM device_tokens WHERE "boundDeviceId"=$1 AND "revokedAt" IS NULL', [originalMachine.deviceId])).rows[0]
    assert.ok(token)
    const caller = { tokenId: token.id, userId: f.actor.userId }
    await withDeviceDatabaseAuthority(caller, () => complete(f.actor, f.runId))
    const [child] = await children(f.runId)
    assert.equal(child.status, 'queued')
    assert.equal(launchPlacements.has(child.id), false)
    assert.deepEqual(lifecycleStarts.filter(item => item.runId === child.id), [{ actor: f.actor, previousRunId: f.runId, runId: child.id, providerContinuation: true }])

    // The source lifecycle may park as soon as completion is committed. Its
    // real credential revocation must stay effective for the old request.
    await factoryAutomaticRuntime.park(pool, f.actor, f.runId)
    await assert.rejects(withDeviceDatabaseAuthority(caller, () => appPool.query('SELECT 1')), DeviceAuthorityRevoked)
    const unavailable = mock.method(factoryAutomaticRuntime, 'start', async () => ({ state: 'unavailable' as const, reason: 'retained_runtime' as const }))
    try {
      await assert.rejects(handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), /Retained task machine unavailable/)
      assert.equal((await row(child.id)).status, 'queued')
      assert.equal((await children(f.runId)).length, 1)
    } finally { unavailable.mock.restore() }
    assert.equal(await handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), true)
    const retained = (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [child.id])).rows[0]
    assert.equal(retained.sandboxId, originalMachine.sandboxId)
    assert.equal(retained.deviceId, originalMachine.deviceId)
    assert.equal(retained.state, 'running')
    assert.equal(launchPlacements.has(child.id), false, 'the next model retains this task VM')
    assert.equal((await children(f.runId)).length, 1)

    // A lost step response may be delivered again after a worker claims. It
    // keeps that live lease and credential, without another park/bootstrap.
    await pool.query(`UPDATE agent_runs SET status='running',"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [child.id])
    const park = mock.method(factoryAutomaticRuntime, 'park', async () => { throw new Error('live worker must not be parked') })
    const start = mock.method(factoryAutomaticRuntime, 'start', async () => { throw new Error('live worker must not be restarted') })
    try {
      assert.equal(await handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), true)
      assert.equal(park.mock.callCount(), 0)
      assert.equal(start.mock.callCount(), 0)
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
    } finally { park.mock.restore(); start.mock.restore() }
    assert.equal(networkAttempts, 0)
  })

  await t.test('concurrent durable handoffs preserve the first new VM provisioning lease', async () => {
    const f = await fixture('provider-cloud-concurrent-launch')
    await complete(f.actor, f.runId)
    const [child] = await children(f.runId)
    // The same Agent normally keeps the task's VM. Here it is already gone, so
    // the continuation needs a new one and two handoffs race to provision it.
    await pool.query(`UPDATE thread_machines SET state='ended',"sandboxId"=NULL WHERE "runId"=$1`, [f.runId])
    let entered!: () => void, release!: () => void
    const creating = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const realCreate = threadMachineProvider.create
    const create = mock.method(threadMachineProvider, 'create', async (...args: Parameters<typeof realCreate>) => {
      entered()
      await held
      return realCreate(...args)
    })
    const first = handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true)
    try {
      await Promise.race([creating, first.then(() => { throw new Error('first handoff ended before provisioning') })])
      const lease = (await pool.query('SELECT "workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1', [child.id])).rows[0]
      assert.ok(lease.workerLeaseId)
      await assert.rejects(handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true), /Thread provisioning in progress/)
      assert.equal((await row(child.id)).status, 'queued')
      assert.deepEqual((await pool.query('SELECT "workerLeaseId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1', [child.id])).rows[0], lease)
      release()
      assert.equal(await first, true)
      assert.equal(create.mock.callCount(), 1)
      assert.equal((await pool.query('SELECT state FROM thread_machines WHERE "runId"=$1', [child.id])).rows[0].state, 'running')
      assert.equal((await children(f.runId)).length, 1)
    } finally { release(); await first.catch(() => undefined); create.mock.restore() }
    assert.equal(networkAttempts, 0)
  })

  await t.test('durable provider handoff rejects stopped, terminal, foreign and changed receipts before touching a VM', async () => {
    const f = await fixture('provider-cloud-handoff-guards')
    await complete(f.actor, f.runId)
    const [child] = await children(f.runId), original = await row(f.runId)
    const park = mock.method(factoryAutomaticRuntime, 'park', async () => { throw new Error('unowned handoff must not park') })
    const start = mock.method(factoryAutomaticRuntime, 'start', async () => { throw new Error('unowned handoff must not start') })
    const handoff = () => handoffFactoryCloudStage(pool, f.actor, f.runId, child.id, true)
    try {
      assert.equal(await handoffFactoryCloudStage(pool, { ...f.actor, userId: 'foreign' }, f.runId, child.id, true), false)
      assert.equal(await handoffFactoryCloudStage(pool, { ...f.actor, workspaceId: randomUUID() }, f.runId, child.id, true), false)
      assert.equal(await handoffFactoryCloudStage(pool, f.actor, null, child.id, true), false)
      assert.equal(await handoffFactoryCloudStage(pool, f.actor, f.runId, child.id), false, 'an admitted provider retry must still pass provider authorization')
      assert.equal(await handoffFactoryCloudStage(pool, f.actor, null, child.id), false, 'omitting the source cannot bypass provider authorization')
      const { rows: [attempt] } = await pool.query('SELECT id,output FROM factory_attempts WHERE "runId"=$1', [child.id])
      await pool.query(`UPDATE factory_attempts SET output=output-'blueprint' WHERE id=$1`, [attempt.id])
      assert.equal(await handoff(), false, 'the provider receipt cannot replace the current worker grant')
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
      await pool.query('UPDATE factory_attempts SET output=$2 WHERE id=$1', [attempt.id, attempt.output])
      for (const runId of [f.runId, child.id]) {
        await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [runId])
        assert.equal(await handoff(), false)
        assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
        await pool.query('UPDATE agent_runs SET "stopRequestedAt"=NULL WHERE id=$1', [runId])
      }
      await pool.query(`UPDATE agent_runs SET status='failed' WHERE id=$1`, [child.id])
      assert.equal(await handoff(), false)
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
      await pool.query(`UPDATE agent_runs SET status='queued' WHERE id=$1`, [child.id])
      await pool.query(`UPDATE agent_runs SET report=jsonb_set(report,'{modelFallback,nextDefinitionDigest}','"changed"') WHERE id=$1`, [f.runId])
      assert.equal(await handoff(), false)
      assert.equal(await recoverProviderFailure(pool, f.actor.userId, f.runId), null)
      await pool.query('UPDATE agent_runs SET report=$2 WHERE id=$1', [f.runId, JSON.stringify(original.report)])
      await pool.query(`UPDATE issues SET status='canceled' WHERE id=$1`, [f.issueId])
      assert.equal(await handoff(), false)
      assert.equal(park.mock.callCount(), 0)
      assert.equal(start.mock.callCount(), 0)
    } finally { park.mock.restore(); start.mock.restore() }
  })

  await t.test('a lost local checkout cannot switch to the Bot’s existing cloud runtime', async () => {
    const f = await fixture('local-device-stays-local')
    const { queueRun } = await import('../lib/agent-runs')
    const { reclaimLostRuns } = await import('../lib/run-leases')
    const { chooseLocalRunModel } = await import('../lib/computer/run-model')
    const issueId = await seedIssue(pool, f.actor.userId, f.actor.workspaceId)
    const { rows: [agent] } = await pool.query('SELECT id,harness,"deviceId" FROM agents WHERE "userId"=$1 AND "deviceId"=$2',
      [f.actor.userId, f.localDeviceId])
    const selection = await chooseLocalRunModel(pool, f.scope, agent, f.secondModel)
    assert.ok(!('error' in selection))
    const { runId } = await queueRun(f.actor.userId, { issueId, agentId: agent.id, repo: f.remote!, ...selection,
      readOnly: true, pinnedDeviceId: f.localDeviceId }, f.botId)
    const source = await row(runId)
    assert.equal(source.agentDefinition.modelDispatch.location, 'local')
    assert.equal(source.agentDefinition.repositoryAdmission, undefined)
    assert.equal(source.deviceId, f.localDeviceId)
    const parent = await parentSnapshot(f.actor), before = launchPlacements.size
    await pool.query(`UPDATE devices SET "sessionClosedAt"=now() WHERE id=$1`, [f.localDeviceId])
    await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now(),"leaseExpiresAt"=now()-interval '1 minute' WHERE id=$1`, [runId])
    await reclaimLostRuns(f.actor.userId)
    assert.equal((await row(runId)).status, 'failed')
    assert.deepEqual(await children(runId), [])
    assert.equal(launchPlacements.size, before)
    assert.deepEqual(await parentSnapshot(f.actor), parent)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [issueId])).rows[0].n, 1)
  })

  await t.test('disabled cloud execution identity cannot move a frozen cloud task onto its available local device', async () => {

    const f = await fixture('provider-cloud-refused')
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1 AND "ownerId"=$2', [f.priorTarget.deviceId, f.actor.userId])
    const beforeParent = await parentSnapshot(f.actor)
    await complete(f.actor, f.runId)
    const original = await row(f.runId)
    assert.equal(original.report.modelFallback.state, 'blocked')
    assert.equal(original.agentDefinition.modelDispatch.location, 'cloud')
    assert.equal(original.report.modelFallback.reasons.find((entry: { choice: { model: string } }) => entry.choice.model === 'fixture-claude-b')?.reason, 'noDevice')
    assert.deepEqual(await children(f.runId), [])
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM agent_runs WHERE "userId"=$1 AND "deviceId"=$2', [f.actor.userId, f.localDeviceId])).rows[0].count, 0)
    assert.deepEqual(await parentSnapshot(f.actor), beforeParent, 'refusal cannot rewrite disabled parent metadata')
    assert.equal(networkAttempts, 0)
  })

  await t.test('a later cloud task skips the remembered 402 within its selected Agent and freezes the healthy source', async () => {
    const f = await fixture('provider-cloud-next-task', false, true)
    await complete(f.actor, f.runId)
    assert.equal((await row(f.runId)).report.modelFallback.state, 'blocked', 'only Codex is left, so the Claude Code thread stops')
    const next = await keys.addApiKey(pool, f.actor.userId, { provider: 'deepseek', apiKey: `fixture-${randomUUID()}` },
      { fetch: (async () => Response.json({ data: [{ id: 'fixture-claude-next' }] })) as typeof fetch })
    assert.notEqual(next.id, f.first.id, 'the healthy source cannot refresh the remembered failed key')
    await order.changeOrder(pool, f.scope, { kind: 'add', entries: [
      { harness: 'claude_code', model: 'fixture-claude-next', source: { kind: 'api_key', keyId: next.id } },
    ] })
    // The healthy Codex preference is before this Claude Code preference. It
    // cannot replace an Agent already chosen for a task or independent check.
    const current = await runtime(f.botId, 'claude_code')
    const selected = await chooseCloudRunModel(pool, f.scope, current.agentId, 'claude_code')
    assert.ok(!('error' in selected), JSON.stringify(selected))
    assert.equal(selected.model, 'fixture-claude-next')
    assert.equal(selected.apiKeyId, next.id)
    assert.equal(selected.modelDispatch?.mode, 'preference')
    assert.equal(selected.modelDispatch?.location, 'cloud')
    const issueId = await seedIssue(pool, f.actor.userId, f.actor.workspaceId)
    const queued = await queueFactoryCloudRun(pool, f.actor, { botId: f.botId, issueId, agentId: current.agentId,
      deviceRepoId: current.repoId, title: 'Read a small fixture file', body: 'Read-only follow-up task.', readOnly: true, ...selected })
    const frozen = await row(queued.runId)
    assert.equal(frozen.agentDefinition.harness, 'claude_code')
    assert.deepEqual(frozen.agentDefinition.apiKey, { keyId: next.id, model: 'fixture-claude-next' })
    assert.equal(frozen.agentDefinition.modelDispatch.mode, 'preference')
    assert.equal(frozen.agentDefinition.executionIdentity.workspaceId, f.actor.workspaceId)
    assert.equal(frozen.agentDefinition.executionIdentity.executionPrincipal, f.actor.userId)
    assert.equal(frozen.agentDefinition.executionIdentity.billingAccount.model.ownerId, f.actor.userId)
    assert.deepEqual(await chooseCloudRunModel(pool, f.scope, current.agentId, 'claude_code', 'fixture-claude-a'),
      { error: 'machineUnavailable', reason: 'pickedUnavailable' }, 'an explicitly selected failed model is still refused')
    assert.equal(networkAttempts, 0)
  })
})
