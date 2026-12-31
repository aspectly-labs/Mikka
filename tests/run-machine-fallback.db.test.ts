import { seedWorkerAssignments } from './support/worker-routing'
import { checkProfileUnderRunLock } from './helpers/claim-profile'
import { observePoolCommits } from '../lib/db/commit-effects'
import { builtinGateway } from '../lib/builtin-gateway/runtime'
import { factoryResourceWorkspace } from './helpers/factory-resource-boundary'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { templateModelsFixture } from './support/template-models'
import { cleanGitHubThreadDispatch } from './support/local-run-fixture'
import { connectGitHub, githubAppStub } from './support/github-app-stub'
import { threadPromptView } from '../lib/thread-prompt'

// The computer's Codex reported gpt-5, the model the person's ChatGPT account lists.
const mac = [{ harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }]

test('initial machine selection and recovery respect the owner’s placement', { skip: !dbUrl }, async t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'community', MIKKA_CLOUD_COMPUTER_TASKS: '1', MIKKA_BYOS_ENABLED: '1' })
  delete process.env.E2B_API_KEY
  await isolateCoordinatorWakes(t)
  const restoreModels = templateModelsFixture()
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  observePoolCommits(pool)
  const steps = await import('../workflows/coordinator/steps')
  const { latestTaskRun } = await import('../lib/thread-dispatch')
  const { reclaimLostRuns, latestCheckpoint } = await import('../lib/run-leases')
  const { claimLocalRun } = await import('../lib/computer/claim')
  const { guardFactoryClaim } = await import('../lib/factory/runtime')
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const users: string[] = []
  // Push is what the person granted on GitHub: the synthetic App is installed on octo/repo with contents: write.
  const github = githubAppStub()
  github.install('octo/repo', { contents: 'write', pull_requests: 'write' })
  let githubAccount = 9_200_000
  t.after(async () => {
    github.restore()
    restoreModels.restore()
    await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM cloud_machines WHERE "ownerId" = ANY($1)', [users])
    await cleanGitHubThreadDispatch(pool, users)
    await builtinGateway()?.stop()
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const seeded = new Map<string, string>()
  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    // Their own GitHub account, which may write to octo/repo; the ordinary admission transaction still runs.
    const githubAccountId = String(++githubAccount)
    await pool.query(`INSERT INTO account (id,"accountId","providerId","userId","createdAt","updatedAt") VALUES ($1,$2,'github',$3,now(),now())`, [randomUUID(), githubAccountId, id])
    github.allowWriter('octo/repo', githubAccountId)
    // Connected in 插件 › GitHub, with the App on the repositories these tasks name: dispatch checks the live list.
    await connectGitHub(github, id, githubAccountId, ['octo/repo', 'octo/read-only-app', 'octo/elsewhere'])
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    // A connected ChatGPT subscription whose account lists gpt-5: 优先使用的模型 is that model by default, 运行位置 云端.
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota) VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'synthetic-subject',$6,$7)`,
      [connection, id, ws.id, `synthetic-${connection}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] }), JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: 'Pro', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: null }] })])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), id, ws.id, connection])
    const issueId = await seedIssue(pool, id, ws.id)
    // A numbered task, so its thread gets a publication branch.
    await pool.query(`UPDATE issues SET content='{"type":"doc","attrs":{"mikka":{"number":7}}}' WHERE id=$1`, [issueId])
    seeded.set(id, ws.id)
    return { id, workspaceId: ws.id, issueId, connection }
  }
  /** An online computer whose Codex reported gpt-5; `takesPart: false` is 参与调度 off. */
  const onlineMac = async (userId: string, takesPart = true, deviceType = 'laptop') => {
    const deviceId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt","protocolVersion") VALUES ($1,$2,'MacBook','local',$4,$5,now(),$3,now(),$6)`, [deviceId, userId, JSON.stringify(mac), deviceType, takesPart, DAEMON_PROTOCOL_VERSION])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`, [randomUUID(), userId, deviceId, `codex-${deviceId.slice(0, 8)}`])
    return deviceId
  }
  async function assign(who: { id: string; workspaceId: string; connection: string }, target: string) {
    const machine = target === 'cloud' ? { place: 'cloud' as const } : {
      place: 'device' as const, deviceId: target,
      agentId: (await pool.query('SELECT id FROM agents WHERE "userId"=$1 AND "deviceId"=$2 AND harness=\'codex\'', [who.id, target])).rows[0].id,
    }
    await seedWorkerAssignments(pool, { ownerId: who.id, workspaceId: who.workspaceId },
      { ...machine, harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: who.connection } })
  }
  // No bot named: the Coordinator of the person's own workspace (each person here has one), as the app resolves it.
  const { chatBotId } = await import('../lib/coordinator/coordinator-bot')
  // The workspace the person was seeded with: the first Coordinator lookup also creates their personal workspace, so "any membership" is not it.
  const ownWorkspace = async (userId: string) => {
    const workspaceId = seeded.get(userId)
    assert.ok(workspaceId, 'a person seeded by this test')
    return workspaceId
  }
  const dispatch = async (userId: string, issueId: string, botId: string | null = null) => steps.dispatchRun(userId, { issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, botId ?? await chatBotId(userId, null, await ownWorkspace(userId)))
  type NoMachine = { error: string; reason: string; card: { title: string; description: string; options: { value: string; action: string }[] } }
  const order = await import('../lib/model-order')
  const runAt = (who: { id: string; workspaceId: string }, location: 'cloud' | 'local') => order.changeOrder(pool, { ownerId: who.id, workspaceId: who.workspaceId }, { kind: 'location', location })
  const actions = (result: NoMachine) => result.card.options.map(option => option.action)
  // Another numbered task of theirs, so its thread gets a publication branch.
  let taskNumber = 100
  const anotherTask = async (userId: string) => {
    const issueId = await seedIssue(pool, userId, await ownWorkspace(userId))
    await pool.query('UPDATE issues SET content=$2::jsonb WHERE id=$1', [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: ++taskNumber } } })])
    return issueId
  }
  const runOf = async (runId: string) => (await pool.query('SELECT "deviceId",status FROM agent_runs WHERE id=$1', [runId])).rows[0]

  async function loseLocalLease(ownerId: string, runId: string, deviceId: string) {
    const { rows: [original] } = await pool.query(`SELECT r.*,t.id AS "taskId",t."sourceEventId",t."attemptId" FROM agent_runs r
      JOIN factory_attempts a ON a."runId"=r.id JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
      WHERE r.id=$1 AND r."userId"=$2 AND t.status='running'`, [runId, ownerId])
    assert.equal(original.status, 'queued')
    assert.equal(original.deviceId, deviceId)
    assert.equal(original.agentDefinition.executionIdentity.billingAccount.runtime.resourceId, deviceId)
    const now = new Date()
    const claim = await factoryResourceWorkspace(pool)(ownerId, original.taskId, () =>
      claimLocalRun(pool, runId, deviceId, new Date(now.getTime() + 90_000), original.agentDefinition.subscription.bindingId,
        async tx => { await guardFactoryClaim(tx, ownerId, deviceId, runId) }))
    assert.equal(claim, 'claimed')
    await pool.query('UPDATE devices SET "lastSeenAt"=$2,"sessionClosedAt"=clock_timestamp() WHERE id=$1', [deviceId, new Date(now.getTime() - 120_000)])
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"='placement-A',"startedAt"=$2,"leaseExpiresAt"=$3 WHERE id=$1`,
      [runId, new Date(now.getTime() - 180_000), new Date(now.getTime() - 1_000)])
    const patch = gzipSync('diff --git a/target.txt b/target.txt\n')
    await pool.query(`INSERT INTO run_checkpoints("runId","baseCommit",patch,files,"updatedAt","userId","takenAt")
      VALUES($1,$2,$3,1,$4,$5,$4)`, [runId, 'a'.repeat(40), patch, now, ownerId])
    await Promise.all(Array.from({ length: 3 }, () => reclaimLostRuns(ownerId, now)))
    await reclaimLostRuns(ownerId, now)
    const { rows: [current] } = await pool.query(`SELECT t."sourceEventId",t."attemptId",t.status,a."runId",a.output FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" WHERE t.id=$1`, [original.taskId])
    assert.equal(current.status, 'blocked')
    assert.equal(current.attemptId, original.attemptId)
    assert.equal(current.runId, runId)
    assert.equal(current.sourceEventId, original.sourceEventId)
    assert.equal(current.output.requestEpoch, original.sourceEventId)
    const { rows } = await pool.query(`SELECT * FROM agent_runs WHERE thread_id=$1 OR "retryOf"=$2`, [original.thread_id, runId])
    assert.equal(rows.length, 1)
    const ended = rows[0]
    assert.equal(ended.id, runId)
    assert.equal(ended.status, 'failed')
    assert.equal(ended.stopReason, 'device_lost')
    assert.equal(ended.error, 'The device disconnected. Reconnect it and resume this thread.')
    assert.equal(ended.deviceId, deviceId)
    assert.equal(ended.agentId, original.agentId)
    assert.equal(ended.botId, original.botId)
    assert.deepEqual(ended.agentDefinition, original.agentDefinition)
    assert.ok(original.promptTaskLength > 0)
    assert.deepEqual(threadPromptView(ended.prompt, ended.promptTaskStart, ended.promptTaskLength),
      threadPromptView(original.prompt, original.promptTaskStart, original.promptTaskLength))
    assert.equal((await latestCheckpoint(runId))?.patch, patch.toString('base64'))
    const { rows: events } = await pool.query(`SELECT kind,payload FROM coordinator_events
      WHERE "runId"=$1 AND kind IN ('run_retried','run_finished')`, [runId])
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'run_finished')
    assert.equal(events[0].payload.summary, ended.error)
    assert.equal(events[0].payload.noMachine, undefined)
    return { ...ended, sourceEventId: current.sourceEventId }
  }

  for (const named of [false, true]) await t.test(`the assigned Worker stays on its own computer even ${named ? 'after a tool names another computer' : 'when the tool names none'}`, async () => {
    const who = await person(named ? 'offered-target' : 'configured-target')
    await runAt(who, 'local')
    const deviceA = await onlineMac(who.id)
    const deviceB = await onlineMac(who.id, true, 'server')
    await assign(who, deviceA)
    const botId = await chatBotId(who.id, null, who.workspaceId)
    const sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload,"deliveredAt")
      VALUES($1,$2,$3,'user_message',$4,$5,now())`, [sourceEventId, who.id, botId, `placement:${sourceEventId}`,
      JSON.stringify({ text: 'Implement the change on the assigned Worker.' })])
    const dispatched = await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', sourceEventId,
      requestKey: `placement:${randomUUID()}`, ...(named ? { target: { deviceId: deviceB } } : {}) }, undefined, botId) as unknown as { runId?: string; error?: string }
    assert.ok(dispatched.runId, JSON.stringify(dispatched))
    const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [dispatched.runId])).rows[0]
    assert.equal(original.deviceId, deviceA)
    assert.equal(original.agentDefinition.pinnedDeviceId, deviceA)
    assert.equal(original.agentDefinition.repositoryAdmission.deviceId, deviceA)
    // Changing defaults applies only to a future assignment.
    await assign(who, deviceB)
    const ended = await loseLocalLease(who.id, original.id, deviceA)
    assert.equal(ended.sourceEventId, sourceEventId)
    assert.equal(ended.botId, botId)
    assert.equal(await claimLocalRun(pool, original.id, deviceB, new Date(Date.now() + 90_000)), 'unavailable')
    assert.equal((await pool.query('SELECT 1 FROM device_repos WHERE "deviceId"=$1', [deviceB])).rowCount, 0)

    // A separately dispatched work item can use B. It cannot inherit A's lease, session or checkpoint.
    const newIssueId = await anotherTask(who.id)
    const next = await dispatch(who.id, newIssueId, botId) as unknown as { runId: string; status: string }
    assert.equal(next.status, 'queued', JSON.stringify(next))
    const { rows: [fresh] } = await pool.query('SELECT * FROM agent_runs WHERE id=$1', [next.runId])
    assert.equal(fresh.issueId, newIssueId)
    assert.notEqual(fresh.thread_id, original.thread_id)
    assert.equal(fresh.deviceId, deviceB)
    assert.notEqual(fresh.agentId, original.agentId)
    assert.equal(fresh.agentDefinition.pinnedDeviceId, deviceB)
    assert.equal(fresh.retryOf, null)
    assert.equal(fresh.continuesRunId, null)
    assert.equal(fresh.sessionId, null)
    assert.equal(await latestCheckpoint(fresh.id), null)
    assert.deepEqual(await runOf(original.id), { deviceId: deviceA, status: 'failed' })
  })

  await t.test('an online computer alone cannot start a task before the owner assigns the Worker', async () => {
    const a = await person('fresh')
    const deviceId = await onlineMac(a.id)
    const result = await dispatch(a.id, a.issueId) as unknown as NoMachine
    assert.equal(result.error, 'workerSetupRequired')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id])).rows[0].n, 0)
    await assign(a, deviceId)
    const queued = await dispatch(a.id, a.issueId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued')
    assert.equal((await runOf(queued.runId)).deviceId, deviceId)
  })

  await t.test('a read-only task and a committing one both run with no push approval or GitHub App check', async () => {
    const r = await person('readonly')
    const deviceId = await onlineMac(r.id)
    await assign(r, deviceId)
    const botId = await chatBotId(r.id, null, await ownWorkspace(r.id))
    // The App is not installed on octo/elsewhere: nothing in Mikka checks that any more (decision 2026-11-02-1600).
    const queued = await steps.dispatchRun(r.id, { issueId: r.issueId, repo: 'octo/elsewhere', readOnly: true, requestKey: `dispatch:${randomUUID()}` }, undefined, botId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued')
    const run = (await pool.query('SELECT "deviceId","agentDefinition" FROM agent_runs WHERE id=$1', [queued.runId])).rows[0]
    assert.equal(run.deviceId, deviceId)
    assert.equal(run.agentDefinition.readOnly, true)
    assert.equal(run.agentDefinition.repositoryAdmission, undefined, 'a read-only run has no task branch')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_publications WHERE "runId"=$1', [queued.runId])).rows[0].n, 0, 'no push branch is reserved')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pending_actions WHERE "userId"=$1', [r.id])).rows[0].n, 0, 'nothing asked the person for an approval')
    const { persistRunCompletion } = await import('../lib/run-publications')
    await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [queued.runId])
    await persistRunCompletion(r.id, queued.runId, { stopReason: 'submitted', report: { summary: 'Findings reported.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null } })
    assert.equal((await runOf(queued.runId)).status, 'succeeded', 'a read-only report has nothing to publish, so it is not blocked on a push')
  })

  await t.test('a committing run is admitted with its task branch whatever the GitHub App says, with no card', async () => {
    const g = await person('github-grant')
    await assign(g, await onlineMac(g.id))
    const botId = await chatBotId(g.id, null, await ownWorkspace(g.id))
    const dispatchTo = (repo: string, issueId: string) => steps.dispatchRun(g.id, { issueId, repo, requestKey: `dispatch:${randomUUID()}` }, undefined, botId) as unknown as Promise<{ error?: string; runId?: string; status?: string }>
    github.install('octo/read-only-app', { contents: 'read', pull_requests: 'write' })
    const queued = await dispatchTo('octo/read-only-app', g.issueId)
    assert.equal(queued.status, 'queued', JSON.stringify(queued))
    const run = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [queued.runId])).rows[0]
    assert.equal(run.agentDefinition.repositoryAdmission.authority, 'owner_credential')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_publications WHERE "runId"=$1 AND branch IS NOT NULL', [queued.runId])).rows[0].n, 1)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pending_actions WHERE "userId"=$1', [g.id])).rows[0].n, 0, 'no approval card')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM repository_settings WHERE "userId"=$1 AND push IS NOT NULL', [g.id])).rows[0].n, 0, 'no Mikka-side push approval is involved')
  })

  await t.test('a missing cloud key cannot move the Worker to the online computer without an explicit assignment', async () => {
    const b = await person('mac')
    const deviceId = await onlineMac(b.id)
    await runAt(b, 'cloud')
    await assign(b, 'cloud')
    const pinned = await dispatch(b.id, b.issueId) as unknown as NoMachine
    assert.equal(pinned.error, 'machineUnavailable', JSON.stringify(pinned))
    assert.deepEqual([pinned.reason, actions(pinned)], ['cloudNotConfigured', ['e2bKey', 'modelSettings']])
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [b.issueId])).rowCount, 0)
    await assign(b, deviceId)
    const result = await dispatch(b.id, b.issueId) as unknown as { runId: string; status: string }
    assert.equal(result.status, 'queued')
    assert.deepEqual(await runOf(result.runId), { deviceId, status: 'queued' })
    await runAt(b, 'local')
    const again = await dispatch(b.id, await anotherTask(b.id)) as unknown as { runId: string; status: string }
    assert.deepEqual(await runOf(again.runId), { deviceId, status: 'queued' })
  })

  // Exercise real admission, binding and failure handling. Only the provider's
  // create call is replaced so the test never starts a remote sandbox.
  const { threadMachineProvider } = await import('../lib/cloud-computer/thread-machines')
  const create = t.mock.method(threadMachineProvider, 'create', async () => { throw new Error('Synthetic E2B capacity refusal') })
  const cloudReady = async (c: { id: string; workspaceId: string; connection: string }) => {
    const botId = await seedBoundBot(pool, c.workspaceId, c.id)
    const cloudDevice = randomUUID(), cloudAgent = randomUUID(), repoId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"lastSeenAt","sessionOpenedAt") VALUES ($1,$2,'Cloud computer','cloud',true,now(),now())`, [cloudDevice, c.id])
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady") VALUES ($1,$2,$3,$4,$5,'running',true)`, [c.workspaceId, c.id, randomUUID(), `sbx-${randomUUID()}`, cloudDevice])
    await pool.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [botId, c.workspaceId, c.id])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`, [cloudAgent, c.id, cloudDevice, `cloud-${cloudAgent.slice(0, 8)}`])
    await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch") VALUES ($1,$2,$3,'/home/user/w','main')`, [repoId, cloudDevice, c.id])
    await pool.query(`INSERT INTO bot_cloud_runtimes ("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES ($1,$2,$3,'codex',$4,$5)`, [botId, c.workspaceId, c.id, cloudAgent, repoId])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,$4,$5,1,'codex_cli','gpt-5')`, [randomUUID(), c.id, c.workspaceId, cloudAgent, c.connection])
    await pool.query(`INSERT INTO user_e2b_keys ("userId",ciphertext,iv,"keyVersion",last4) VALUES ($1,'x','x',1,'abcd')`, [c.id])
    await assign(c, 'cloud')
    return { botId, cloudDevice, cloudAgent }
  }

  for (const profileMode of ['default', 'unconfigured', 'fixed'] as const) await t.test(profileMode === 'unconfigured'
    ? 'a Worker with no saved assignment cannot start on an available cloud or local machine'
    : `${profileMode} cloud startup failure preserves the role and account even with a capable local Agent`, async () => {
    const who = await person(`profile-startup-${profileMode}`)
    await pool.query('UPDATE issues SET content=$2::jsonb WHERE id=$1', [who.issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: 701 + ['default', 'unconfigured', 'fixed'].indexOf(profileMode) } } })])
    const { botId, cloudAgent, cloudDevice } = await cloudReady(who)
    await runAt(who, 'cloud')
    const deviceId = await onlineMac(who.id, true, 'server')
    const { resolveModelDispatch } = await import('../lib/model-dispatch')
    const dispatchScope = { ownerId: who.id, workspaceId: who.workspaceId, botId }
    const check = { bindSubscription: false, skipCatalogueRefresh: true, probeQuota: false }
    const original = await resolveModelDispatch(pool, dispatchScope, null, 'cloud', undefined, check)
    assert.equal(original.kind, 'cloud')
    const local = await resolveModelDispatch(pool, dispatchScope, null, 'local', undefined, { ...check, exactEntry: original.entry })
    assert.equal(local.kind, 'device')
    assert.equal(local.deviceId, deviceId)
    assert.equal(local.model, 'gpt-5')
    assert.deepEqual(local.entry.source, original.entry.source)
    const profiles = await import('../lib/factory/agent-profile')
    let profileId: string | undefined
    if (profileMode !== 'default') {
      const { DEFAULT_WORKER_ROUTING } = await import('../lib/factory/worker-contract')
      const profile = await new profiles.AgentProfileStore(pool).create(dispatchScope, {
        name: 'Recovery role', instructions: 'Keep this frozen responsibility through startup recovery.',
      }, undefined, undefined, profileMode === 'fixed'
        ? { ...DEFAULT_WORKER_ROUTING, place: 'cloud', harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: who.connection } }
        : DEFAULT_WORKER_ROUTING)
      profileId = profile.id
    }
    const sourceEventId = randomUUID()
    await pool.query(`INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey",payload,"deliveredAt") VALUES ($1::uuid,$2,$3,'user_message',$1::text,$4,now())`, [sourceEventId, who.id, botId, JSON.stringify({ text: 'Run the recovery role.', ...(profileId ? { profileId } : {}) })])
    const before = create.mock.callCount()
    const result = await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo',
      sourceEventId, requestKey: `startup:${randomUUID()}` }, undefined, botId) as unknown as NoMachine
    if (profileMode === 'unconfigured') {
      assert.equal(result.error, 'workerSetupRequired', JSON.stringify(result))
      assert.equal(before, create.mock.callCount())
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "userId"=$1', [who.id])).rowCount, 0)
      return
    }
    assert.equal(result.error, 'machineUnavailable', JSON.stringify(result))
    assert.deepEqual([result.reason, actions(result)], ['cloudTemporarilyUnavailable', ['modelSettings']])
    assert.equal(create.mock.callCount(), before + 1)
    const { rows: runs } = await pool.query(`SELECT r.*,m.state FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r."userId"=$1`, [who.id])
    assert.equal(runs.length, 1, 'no second worker was queued')
    const run = runs[0]
    assert.equal(run.status, 'failed')
    assert.equal(run.state, 'ended')
    assert.equal(run.agentId, cloudAgent)
    assert.equal(run.deviceId, cloudDevice)
    assert.equal(run.continuesRunId, null)
    assert.equal(run.sessionId, null)
    assert.equal(run.agentDefinition.model, 'gpt-5')
    assert.equal(run.agentDefinition.agentProfile.profileId, profileId ?? 'default')
    assert.equal(run.agentDefinition.agentProfile.targetEntry.model, 'gpt-5')
    assert.deepEqual(run.agentDefinition.agentProfile.targetEntry, run.agentDefinition.modelDispatch.entry)
    assert.equal(run.agentDefinition.profileOriginRunId, undefined)
    const source = await pool.query('SELECT "connectionId" FROM byos_bindings WHERE id=$1', [run.agentDefinition.subscription.bindingId])
    assert.equal(source.rows[0].connectionId, who.connection)
    if (profileId) assert.match(run.agentDefinition.agentProfile.instructions, /Keep this frozen responsibility/)
    await checkProfileUnderRunLock(pool, run.id)
    const { rows: tasks } = await pool.query(`SELECT t."sourceEventId",t.status,a."runId" FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" WHERE t."userId"=$1 AND t."issueId"=$2`, [who.id, who.issueId])
    assert.deepEqual(tasks, [{ sourceEventId, status: 'blocked', runId: run.id }])
  })

  await t.test('a failed cloud start returns the same actionable error with and without a local server', async () => {
    const c = await person('cloud')
    const { botId } = await cloudReady(c)
    await runAt(c, 'cloud')
    // With no named selection, route to this same authorized Bot. A refused
    // start has a failed infrastructure receipt, never an active worker.
    const unnamed = await dispatch(c.id, c.issueId) as unknown as NoMachine
    assert.equal(unnamed.error, 'machineUnavailable')
    const ended = async () => (await pool.query(`SELECT r."botId",r.status,r."stopReason",r."stopRequestedAt",m.state FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r."userId"=$1`, [c.id])).rows
    const failure = { botId, status: 'failed', stopReason: 'device_lost', stopRequestedAt: null, state: 'ended' }
    assert.deepEqual(await ended(), [failure])
    const refused = await dispatch(c.id, await anotherTask(c.id), botId) as unknown as NoMachine
    assert.equal(refused.error, 'machineUnavailable', 'an error the person can act on')
    assert.deepEqual([refused.reason, actions(refused)], ['cloudTemporarilyUnavailable', ['modelSettings']])
    assert.deepEqual(await ended(), [failure, failure], 'both paths end cleanly, never a forged owner stop')
    const frozen = (await pool.query(`SELECT r."agentDefinition"->>'harness' AS harness FROM agent_runs r LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r."userId"=$1`, [c.id])).rows[0]
    assert.equal(frozen.harness, 'codex', 'every cloud run freezes its definition when it is created')
    const deviceId = await onlineMac(c.id, true, 'server')
    const online = await dispatch(c.id, await anotherTask(c.id), botId) as unknown as NoMachine
    assert.deepEqual([online.error, online.reason, actions(online)], ['machineUnavailable', 'cloudTemporarilyUnavailable', ['modelSettings']])
    assert.deepEqual(await ended(), [failure, failure, failure])
    const pinned = await steps.dispatchRun(c.id, { issueId: await anotherTask(c.id), repo: 'octo/repo',
      requestKey: `dispatch:${randomUUID()}` }, undefined, botId) as unknown as NoMachine
    assert.deepEqual([pinned.error, pinned.reason, actions(pinned)], ['machineUnavailable', 'cloudTemporarilyUnavailable', ['modelSettings']])
    assert.deepEqual(await ended(), [failure, failure, failure, failure])
    const { rows: cards } = await pool.query(`SELECT payload FROM coordinator_events WHERE "userId"=$1 AND kind='run_finished'`, [c.id])
    assert.equal(cards.length, 4)
    for (const { payload } of cards) assert.ok(payload.noMachine)

    await runAt(c, 'local')
    await assign(c, deviceId)
    const result = await dispatch(c.id, await anotherTask(c.id), botId) as unknown as { runId: string; status: string }
    assert.deepEqual([result.status, (await runOf(result.runId)).deviceId], ['queued', deviceId])
  })

  await t.test('a disconnected local task stays on its original Agent even when the owner also has cloud compute', async () => {
    const c = await person('offline')
    const { botId } = await cloudReady(c)
    const server = await onlineMac(c.id, true, 'server')
    await assign(c, server)
    const dispatched = await dispatch(c.id, c.issueId, botId)
    assert.ok('runId' in dispatched && dispatched.runId, JSON.stringify(dispatched))
    const { runId } = dispatched
    const before = create.mock.callCount()
    const ended = await loseLocalLease(c.id, runId, server)
    assert.equal(create.mock.callCount(), before)
    assert.equal(ended.parentRunId, null)
    assert.equal(ended.threadRelation, null)
    assert.ok(ended.thread_id)
    assert.equal((await latestTaskRun(pool, c.id, c.issueId))?.id, runId)
    assert.equal((await pool.query('SELECT 1 FROM computer_run_bindings WHERE "ownerId"=$1', [c.id])).rowCount, 0)
    assert.equal((await pool.query('SELECT 1 FROM thread_machines WHERE "ownerId"=$1', [c.id])).rowCount, 0)
  })

  await t.test('a server has no priority over an assigned laptop and a disabled Worker cannot be revived by a tool target', async () => {
    const d = await person('devices')
    const mac = await onlineMac(d.id)
    const server = await onlineMac(d.id, true, 'server')
    const off = await onlineMac(d.id, false)
    await assign(d, mac)
    const used = new Set<string>()
    for (const number of [11, 12, 13, 14]) {
      const issueId = await seedIssue(pool, d.id, d.workspaceId)
      await pool.query(`UPDATE issues SET content=$2::jsonb WHERE id=$1`, [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number } } })])
      const result = await dispatch(d.id, issueId) as unknown as { runId: string }
      used.add((await runOf(result.runId)).deviceId)
    }
    assert.deepEqual([...used], [mac])
    assert.ok(!used.has(off) && !used.has(server))
    const e = await person('manual')
    const kept = await onlineMac(e.id)
    await assign(e, kept)
    await onlineMac(e.id, true, 'server')
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [kept])
    const none = await dispatch(e.id, e.issueId) as unknown as NoMachine
    assert.equal(none.error, 'executionPlaceInvalid', JSON.stringify(none))
    const named = await steps.dispatchRun(e.id, { issueId: e.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, await chatBotId(e.id, null, await ownWorkspace(e.id))) as unknown as NoMachine
    assert.equal(named.error, 'executionPlaceInvalid', JSON.stringify(named))
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [e.id])).rows[0].n, 0)
  })
})
