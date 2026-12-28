// A subscription's quota runs out mid-run (stop reason `quota_exhausted`):
// with 「订阅额度用完后，自动改用 API Key」 on and a key for the run's Agent the
// run goes on at once on that key; otherwise it pauses for the person, who can
// resume it on a key or retry it with its original credential. Real
// PostgreSQL, the real dispatch, completion and claim. Provider, machine and
// background workflow transports use isolated fixtures.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { MODEL_CREDENTIAL_HEADER, PROJECT_ENVIRONMENT_HEADER, RECOVERY_WORKTREE_HEADER, REPO_ORIGIN_HEADER } from '@mikka/protocol/device'
import { normalizeRepository } from '@mikka/protocol/repository'
import { emptyRunReport } from '@mikka/protocol/run'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { recordPushGrant } from './support/github-app-stub'
import { enterprisePrincipal } from '../lib/enterprise/principal'
import { sealSecret, userE2bKeyAad } from '../lib/secrets/crypto'
import { seedRunProjectResources } from './helpers/run-project-resources'
import { gatewayCatalog } from './support/gateway-catalog'
import { templateModelsFixture } from './support/template-models'
import { threadPromptView } from '../lib/thread-prompt'

test('quota exhausted mid-run: continue on the person\'s key, else pause with the reset; resume and retry actions', { skip: !dbUrl }, async t => {
  const saved = { key: process.env.WORKSPACE_SECRETS_KEY, byos: process.env.MIKKA_BYOS_ENABLED, liteLLMUrl: process.env.MIKKA_LITELLM_URL, liteLLMKey: process.env.MIKKA_LITELLM_MASTER_KEY, e2b: process.env.E2B_API_KEY }
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  process.env.MIKKA_BYOS_ENABLED = '1'
  process.env.MIKKA_LITELLM_URL = 'https://models.example.test/v1'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-quota-fallback'
  process.env.E2B_API_KEY = 'synthetic-quota-e2b-key'
  delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
  delete process.env.MIKKA_FACTORY_ROUTING_ENABLED
  const next = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest: next.RouteRequest, RouteResponse: next.RouteResponse, after: () => {} } })
  await (await import('./support/coordinator-wake')).isolateCoordinatorWakes(t)
  const { Client, Pool } = await import('pg')
  const query = Client.prototype.query
  let resourceReads = 0
  t.mock.method(Client.prototype, 'query', function (this: InstanceType<typeof Client>, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text
    if (text?.includes('FOR SHARE OF repo,device,agent')) resourceReads++
    return Reflect.apply(query, this, args)
  })
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { fakeThreadMachines } = await import('./support/thread-machine-fake')
  const machines = await fakeThreadMachines(pool, [{ harness: 'claude_code', installed: true, subscriptionBroker: true, toolApproval: true }])
  const templates = templateModelsFixture(['subscription-model'], { hostedSizes: true })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  // The real APP and Workspace pools each have one connection. Fixture setup
  // and lock observation use the separate PG pool above, never an auth mock.
  appPool.options.max = 1
  workspacePool.options.max = 1
  const { actAs } = await import('../lib/acting-user')
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  const { withTaskWorkspace } = await import('../lib/task-workspace')
  const keys = await import('../lib/model-api-keys')
  const { queueRun } = await import('../lib/agent-runs')
  const { workerDefinitionDigest } = await import('../lib/agent-kit/worker-digest')
  const { persistRunCompletion } = await import('../lib/run-publications')
  const { reclaimLostRuns } = await import('../lib/run-leases')
  const quota = await import('../lib/run-quota')
  const { threadQuotaView } = await import('../lib/run-quota-view')
  const { hashDeviceToken } = await import('../lib/device-link')
  const claimRoute = await import('../app/v1/devices/[deviceId]/runs/[runId]/claim/route')
  const users: string[] = []
  const cloudWorkspaces: string[] = []
  t.after(async () => {
    templates.restore()
    machines.restore()
    for (const [name, value] of [['WORKSPACE_SECRETS_KEY', saved.key], ['MIKKA_BYOS_ENABLED', saved.byos], ['MIKKA_LITELLM_URL', saved.liteLLMUrl], ['MIKKA_LITELLM_MASTER_KEY', saved.liteLLMKey], ['E2B_API_KEY', saved.e2b]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value
    await pool.query('DELETE FROM mikka_workspace_entitlements WHERE "workspaceId" = ANY($1::uuid[])', [cloudWorkspaces])
    await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM thread_machines WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM computer_run_bindings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM "session" WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_api_key_runs m USING agent_runs r WHERE r.id=m."runId" AND r."userId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_native_runs n USING agent_runs r WHERE r.id=n."runId" AND r."userId" = ANY($1)', [users])
    await pool.query('DELETE FROM run_publications WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM run_tokens t USING agent_runs r WHERE r.id=t."runId" AND r."userId" = ANY($1)', [users]).catch(() => undefined)
    await pool.query('UPDATE agent_runs SET "retryOf"=NULL WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM user_e2b_keys WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_connections WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM device_tokens WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_cloud_runtimes WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_desktops WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM cloud_machines WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM device_repos WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM repository_settings WHERE "userId" = ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const models = (ids: string[]) => (async () => Response.json({ data: ids.map(id => ({ id })) })) as unknown as typeof fetch
  const addKey = (ownerId: string, provider: 'anthropic' | 'openai', listed: string[]) =>
    keys.addApiKey(pool, ownerId, { provider, apiKey: `sk-${randomBytes(16).toString('hex')}` }, { env: process.env, fetch: models(listed) })
  const task = async (ownerId: string, workspaceId: string) => {
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    await pool.query(`UPDATE issues SET content=$2 WHERE id=$1`, [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: Math.floor(Math.random() * 1e6) + 1 } } })])
    return issueId
  }
  /** A person, their workspace and bot, and their own device with Claude Code and Codex. */
  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    const botId = await seedBoundBot(pool, ws.id, id)
    const remote = `https://github.com/mikka-ci/run-quota-${randomUUID()}.git`
    // An installation row an earlier build recorded; admission no longer reads it (decision 2026-11-02-1600).
    await recordPushGrant(pool, id, normalizeRepository(remote).key)
    const deviceId = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt") VALUES ($1,$2,'Laptop','local',true,$3,now(),$4,now())`,
      [deviceId, id, DAEMON_PROTOCOL_VERSION, JSON.stringify([{ harness: 'claude_code', installed: true, toolApproval: true }, { harness: 'codex', installed: true, toolApproval: true }])])
    const agents: Record<'claude_code' | 'codex', string> = { claude_code: randomUUID(), codex: randomUUID() }
    for (const [harness, agentId] of Object.entries(agents)) await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,$4,$5)', [agentId, id, deviceId, harness, `${harness}-${agentId.slice(0, 8)}`])
    const token = `synthetic-${randomUUID()}`
    await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), id, hashDeviceToken(token)])
    return { id, workspaceId: ws.id, botId, remote, deviceId, agents, token }
  }
  type Person = Awaited<ReturnType<typeof person>>
  /** A connected Claude subscription bound to the person's Claude Code Agent. */
  const subscribe = async (p: Person) => {
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject") VALUES ($1,$2,$3,'claude','connected',1,$5,$4,'synthetic-subject')`, [connection, p.id, p.workspaceId, 'a'.repeat(64), `synthetic-${connection}`])
    const binding = randomUUID()
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,$4,$5,1,'claude_code_cli','subscription-model')`, [binding, p.id, p.workspaceId, p.agents.claude_code, connection])
    return { connection, binding }
  }
  const start = async ({ runId }: { runId: string }) => {
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"worktreePath"='/tmp/wt',"startedAt"=now(),"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [runId, `session-${runId}`])
    return runId
  }
  const running = async (p: Person, harness: 'claude_code' | 'codex', model?: string, issueId?: string) =>
    start(await queueRun(p.id, { issueId: issueId ?? await task(p.id, p.workspaceId), agentId: p.agents[harness], repo: p.remote, model: model ?? (harness === 'claude_code' ? 'subscription-model' : 'gpt-fixture') }, p.botId))
  // An explicit model without dispatch metadata takes quota recovery. Ordered
  // subscription runs take the separate provider-failure path.
  const factorySubscription = async (p: Person) => {
    const { queueTaskRun } = await import('../lib/factory/queue-local')
    const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
    const { binding, connection } = await subscribe(p)
    const entry = { id: randomUUID(), harness: 'claude_code', model: 'subscription-model', source: { kind: 'subscription', connectionId: connection } } as const
    const agentProfile = builtinAgentProfileSelection({ ownerId: p.id, workspaceId: p.workspaceId }, entry)
    await pool.query('UPDATE byos_connections SET "modelCatalog"=$2,quota=$3 WHERE id=$1', [connection, { revision: '1', models: [entry.model] },
      { vendor: 'claude_code', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .1, resetsAt }] }])
    await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,'catalogue',$4,1,'claude_cpa',$5)`, [randomUUID(), p.id, p.workspaceId, connection, entry.model])
    return start(await queueTaskRun(p.id, { issueId: await task(p.id, p.workspaceId), agentId: p.agents.claude_code, repo: p.remote,
      model: entry.model, subscriptionBindingId: binding, agentProfile }, p.botId))
  }
  // Kill the writer on PostgreSQL's COMMIT acknowledgement, before any run-end or machine wake.
  const crashAfterSettlement = (userId: string, runId: string, publication = false) => {
    const code = `
      import { Client } from 'pg'
      import { retryQuotaPausedRun } from './lib/run-quota.ts'
      const query = Client.prototype.query, writers = new WeakSet()
      Client.prototype.query = function (...args) {
        const statement = typeof args[0] === 'string' ? args[0] : args[0]?.text
        const result = Reflect.apply(query, this, args)
        if (/insert into "agent_runs"/i.test(statement)) writers.add(this)
        if (writers.has(this) && /^commit/i.test(statement)) return result.then(() => process.kill(process.pid, 'SIGKILL'))
        return result
      }
      const [userId, runId, publication] = process.argv.slice(1)
      if (publication === 'true') {
        const { persistRunCompletion } = await import('./lib/run-publications.ts')
        const { emptyRunReport } = await import('@mikka/protocol/run')
        await persistRunCompletion(userId, runId, { stopReason: 'quota_exhausted', report: emptyRunReport('Stopped on the usage limit.') })
      } else await retryQuotaPausedRun(userId, runId)
      process.exit(1)`
    const writer = spawnSync(process.execPath, ['--import', './scripts/server-test.mjs', '--import', 'tsx', '--input-type=module', '-e', code, userId, runId, String(publication)],
      { timeout: 30_000, encoding: 'utf8' })
    assert.equal(writer.signal, 'SIGKILL', writer.stderr)
  }
  const assertAdopted = async (runId: string) => {
    const current = await pool.query(`SELECT 1 FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1 AND t.status='running'`, [runId])
    assert.equal(current.rowCount, 1, 'Factory adopted the authorized retry')
  }
  const quotaEnd = (p: Person, runId: string, resetsAt: string | null) =>
    persistRunCompletion(p.id, runId, { stopReason: 'quota_exhausted', report: { ...emptyRunReport('Stopped on the usage limit.'), resetsAt } })
  const row = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [runId])).rows[0]
  const events = async (runId: string) => (await pool.query('SELECT kind,"dedupeKey","issueId","botId",payload FROM coordinator_events WHERE "runId"=$1 ORDER BY "createdAt"', [runId])).rows
  const continuations = async (runId: string) => (await pool.query('SELECT * FROM agent_runs WHERE "retryOf"=$1', [runId])).rows
  const claim = (p: Person, runId: string) => claimRoute.POST(new Request(`https://mikka.test/v1/devices/${p.deviceId}/runs/${runId}/claim`, {
    method: 'POST', headers: { 'x-mikka-device-session': '1', 'x-mikka-client-version': '0.0.456', authorization: `Bearer ${p.token}`, [REPO_ORIGIN_HEADER]: '1', [MODEL_CREDENTIAL_HEADER]: '1', [PROJECT_ENVIRONMENT_HEADER]: '1', [RECOVERY_WORKTREE_HEADER]: '1' },
  }), { params: Promise.resolve({ deviceId: p.deviceId, runId }) })
  const failsWith = async (work: Promise<unknown>, code: string) => assert.rejects(work, (error: { code?: string }) => error.code === code)
  const resetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString()

  for (const mutation of ['repository', 'environment-revision', 'environment-archive', 'project-archive', 'branch'] as const)
    for (const automatic of [true, false]) await t.test(`${automatic ? 'automatic quota completion' : 'manual quota retry'} refuses ${mutation} before a child or extra parent mutation`, async () => {
      const p = await person(`quota-resource-${mutation}-${automatic}`)
      await subscribe(p)
      const issueId = await task(p.id, p.workspaceId)
      const resources = await seedRunProjectResources(pool, { ownerId: p.id, workspaceId: p.workspaceId, issueId,
        repositoryKey: normalizeRepository(p.remote).key, runtime: 'local', harness: 'claude_code' })
      const botId = await seedBoundBot(pool, p.workspaceId, p.id, { environmentId: resources.environment!.id })
      const runId = await running({ ...p, botId }, 'claude_code', undefined, issueId)
      const frozen = (await row(runId)).agentDefinition
      assert.equal(frozen.projectExecution.environment.id, resources.environment!.id)
      if (!automatic) await quotaEnd(p, runId, resetsAt)
      else await addKey(p.id, 'anthropic', ['subscription-model'])
      await resources.refuse(mutation)
      const before = await row(runId), beforeEvents = await events(runId)
      const expected = mutation === 'repository' || mutation === 'branch' ? 'projectRepositoryDenied'
        : mutation === 'project-archive' ? 'projectArchived' : 'projectEnvironmentUnavailable'
      if (automatic) {
        await quotaEnd(p, runId, resetsAt)
        const stopped = await row(runId)
        assert.equal(stopped.status, 'paused'); assert.equal(stopped.stopReason, 'quota_exhausted')
        assert.deepEqual(stopped.agentDefinition, frozen)
        assert.equal(stopped.finishedAt, null); assert.equal(stopped.leaseExpiresAt, null)
        const recorded = await events(runId)
        assert.equal(recorded.length, 1); assert.equal(recorded[0].kind, 'run_blocked')
        assert.equal(recorded[0].payload.reasonCode, expected)
        await quotaEnd(p, runId, null)
        assert.deepEqual(await row(runId), stopped, 'the legitimate completion is idempotent after refusal')
        assert.deepEqual(await events(runId), recorded)
      } else {
        await failsWith(quota.retryQuotaPausedRun(p.id, runId), expected)
        assert.deepEqual(await row(runId), before)
        assert.deepEqual(await events(runId), beforeEvents)
      }
      assert.deepEqual(await continuations(runId), [])
    })

  for (const environment of [false, true]) await t.test(`legacy quota source cannot acquire ${environment ? 'a new Environment' : 'a changed branch'}`, async () => {
    const p = await person(`quota-legacy-resource-${environment}`)
    await subscribe(p)
    const runId = await running(p, 'claude_code')
    await quotaEnd(p, runId, resetsAt)
    const legacy = await row(runId)
    delete legacy.agentDefinition.projectExecution
    legacy.agentDefinition.definitionDigest = workerDefinitionDigest(legacy.agentDefinition)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, JSON.stringify(legacy.agentDefinition)])
    const resources = await seedRunProjectResources(pool, { ownerId: p.id, workspaceId: p.workspaceId, issueId: legacy.issueId,
      repositoryKey: normalizeRepository(p.remote).key, runtime: 'local', harness: 'claude_code', environment })
    // A configured branch now lives on the task's environment, so a changed branch also brings an environment.
    if (!environment) await resources.refuse('branch')
    const before = await row(runId), history = await events(runId)
    await failsWith(quota.retryQuotaPausedRun(p.id, runId), 'projectEnvironmentUnavailable')
    assert.deepEqual(await row(runId), before); assert.deepEqual(await events(runId), history)
    assert.deepEqual(await continuations(runId), [])
  })

  await t.test('(a) setting on and a key: the run ends quota_exhausted and goes on frozen on the key, in its worktree and session', async () => {
    const p = await person('quota-switch')
    const { connection, binding } = await subscribe(p)
    const runId = await running(p, 'claude_code')
    assert.equal((await row(runId)).agentDefinition.subscription.bindingId, binding, 'the run is on the subscription')
    const key = await addKey(p.id, 'anthropic', ['subscription-model', 'key-model-b'])

    await quotaEnd(p, runId, resetsAt)
    const original = await row(runId)
    assert.equal(original.status, 'failed')
    assert.equal(original.stopReason, 'quota_exhausted')
    assert.equal(original.pauseReason, null)
    assert.equal(original.quotaResetsAt.toISOString(), resetsAt)
    const [continuation, ...more] = await continuations(runId)
    assert.equal(more.length, 0)
    assert.equal(continuation.status, 'queued')
    assert.equal(continuation.deviceId, p.deviceId)
    assert.equal(continuation.deviceRepoId, original.deviceRepoId)
    assert.equal(continuation.issueId, original.issueId)
    assert.equal(continuation.botId, p.botId)
    assert.ok(original.promptTaskLength > 0)
    assert.deepEqual(threadPromptView(continuation.prompt, continuation.promptTaskStart, continuation.promptTaskLength),
      threadPromptView(original.prompt, original.promptTaskStart, original.promptTaskLength))
    assert.deepEqual(continuation.agentDefinition.apiKey, { keyId: key.id, model: 'subscription-model' })
    assert.equal(continuation.agentDefinition.modelSource, 'api_key')
    assert.equal(continuation.agentDefinition.subscription, undefined)
    assert.equal(continuation.agentDefinition.model, 'subscription-model')

    const recorded = await events(runId)
    assert.deepEqual(recorded.map(event => event.kind), ['run_credential_switched'], 'no run_finished besides it')
    assert.equal(recorded[0].dedupeKey, `run_credential_switched:${runId}`)
    assert.equal(recorded[0].issueId, original.issueId)
    assert.equal(recorded[0].botId, p.botId)
    assert.deepEqual(recorded[0].payload, {
      reason: 'quota_exhausted',
      from: { kind: 'subscription', provider: 'claude', connectionId: connection },
      to: { kind: 'api_key', keyId: key.id, provider: 'anthropic', name: null, last4: key.last4, model: 'subscription-model' },
      retryRunId: continuation.id, resetsAt,
    })

    // A replayed completion changes nothing.
    await quotaEnd(p, runId, null)
    assert.equal((await continuations(runId)).length, 1)
    assert.equal((await events(runId)).length, 1)

    // The claim continues the same worktree and session on this device, on the key.
    const response = await claim(p, continuation.id)
    const text = await response.text()
    assert.equal(response.status, 200, text)
    const assignment = JSON.parse(text)
    assert.equal(assignment.continuesRunId, runId)
    assert.equal(assignment.resumeSessionId, `session-${runId}`)
    assert.equal(assignment.requireWorktreeContinuation, true)
    assert.match(assignment.followUp, /usage limit/)
    assert.equal(assignment.modelCredential.protocol, 'anthropic')
    assert.equal(assignment.subscriptionBinding, undefined)
  })

  await t.test('(b) no key: the run is paused with the reset, holds no lease, is not reclaimed, and the card says noApiKey', async () => {
    const p = await person('quota-no-key')
    const runId = await running(p, 'codex', 'gpt-fixture')
    await quotaEnd(p, runId, resetsAt)
    const paused = await row(runId)
    assert.equal(paused.status, 'paused')
    assert.equal(paused.pauseReason, 'quota_exhausted')
    assert.equal(paused.stopReason, 'quota_exhausted')
    assert.equal(paused.quotaResetsAt.toISOString(), resetsAt)
    assert.equal(paused.leaseExpiresAt, null)
    assert.equal(paused.finishedAt, null)
    assert.equal((await continuations(runId)).length, 0)
    const recorded = await events(runId)
    assert.deepEqual(recorded.map(event => event.kind), ['run_quota_paused'])
    assert.equal(recorded[0].dedupeKey, `run_quota_paused:${runId}`)
    assert.deepEqual(recorded[0].payload, {
      reason: 'quota_exhausted', provider: 'codex', connectionId: null, resetsAt, why: 'noApiKey',
      actions: [{ action: 'addApiKey' }, { action: 'retryAfterReset', at: resetsAt }],
    })
    const { readUsageLimits } = await import('../lib/usage-limits')
    assert.deepEqual(await readUsageLimits(pool, p.id, p.workspaceId), [
      { provider: 'codex', connectionId: null, resetsAt, pausedThreadIds: [runId] },
    ])
    await reclaimLostRuns(p.id, new Date(Date.now() + 3_600_000))
    assert.equal((await row(runId)).status, 'paused', 'a paused run is not lost')
    await quotaEnd(p, runId, null)
    assert.equal((await row(runId)).quotaResetsAt.toISOString(), resetsAt, 'a replay does not change it')

    // The open thread's card: paused, the reset, no key yet; nothing for anyone else.
    assert.deepEqual(await threadQuotaView(p.id, [runId], runId), { switched: [], paused: { runId, subscription: 'codex', plan: null, resetsAt, keyReady: false } })

    // (d) resume on a key: none yet, then one added.
    await failsWith(quota.resumeQuotaPausedRunOnApiKey(p.id, runId), 'apiKeyNotFound')
    assert.equal((await row(runId)).status, 'paused')
    const other = await person('quota-intruder')
    await failsWith(quota.resumeQuotaPausedRunOnApiKey(other.id, runId), 'runNotFound')
    // Someone else's key, not shared with the owner, is never used to continue the owner's run.
    await addKey(other.id, 'openai', ['intruder-model'])
    await failsWith(quota.resumeQuotaPausedRunOnApiKey(p.id, runId), 'apiKeyNotFound')
    assert.deepEqual(await threadQuotaView(other.id, [runId], runId), { switched: [], paused: null })
    const key = await addKey(p.id, 'openai', ['gpt-fixture'])
    assert.equal((await threadQuotaView(p.id, [runId], runId)).paused?.keyReady, true, 'the card offers 用 API Key 继续 once a key exists')
    const { runId: retryRunId } = await quota.resumeQuotaPausedRunOnApiKey(p.id, runId)
    assert.deepEqual(await threadQuotaView(p.id, [runId, retryRunId], retryRunId), {
      switched: [{ runId, subscription: 'codex', plan: null, key: { provider: 'openai', name: null, model: 'gpt-fixture' } }], paused: null,
    })
    assert.deepEqual(await quota.resumeQuotaPausedRunOnApiKey(p.id, runId), { runId: retryRunId }, 'idempotent')
    const original = await row(runId)
    assert.equal(original.status, 'failed')
    assert.equal(original.pauseReason, null)
    assert.equal(original.stopReason, 'quota_exhausted')
    const [continuation, ...more] = await continuations(runId)
    assert.equal(more.length, 0)
    assert.equal(continuation.id, retryRunId)
    assert.deepEqual(continuation.agentDefinition.apiKey, { keyId: key.id, model: 'gpt-fixture' })
    const switched = (await events(runId)).filter(event => event.kind === 'run_credential_switched')
    assert.equal(switched.length, 1)
    assert.deepEqual(switched[0].payload, {
      reason: 'quota_exhausted',
      from: { kind: 'subscription', provider: 'codex', connectionId: null },
      to: { kind: 'api_key', keyId: key.id, provider: 'openai', name: null, last4: key.last4, model: 'gpt-fixture' },
      retryRunId, resetsAt,
    })
    await failsWith(quota.retryQuotaPausedRun(p.id, retryRunId), 'runNotActive')
  })

  await t.test('a paused historical run with conflicting routing cannot switch to the new key', async () => {
    const p = await person('quota-frozen-routing')
    await subscribe(p)
    const runId = await running(p, 'claude_code')
    await quotaEnd(p, runId, resetsAt)
    await addKey(p.id, 'anthropic', ['subscription-model'])
    const { agentDefinition } = await row(runId)
    agentDefinition.modelDispatch = { mode: 'preference', ...agentDefinition.modelDispatch, routing: { version: 2, model: 'other-model', harness: 'claude_code', tier: 'light', required: 'light', reason: 'difficulty_fit' } }
    agentDefinition.definitionDigest = workerDefinitionDigest(agentDefinition)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, JSON.stringify(agentDefinition)])
    const paused = await row(runId)
    assert.equal(paused.status, 'paused')
    assert.equal((await quota.planQuotaExhausted(pool, paused))?.why, 'noApiKey')
    assert.equal(await quota.quotaKeyReady(pool, paused), false)
    await failsWith(quota.resumeQuotaPausedRunOnApiKey(p.id, runId), 'apiKeyNotFound')
    assert.deepEqual(await row(runId), paused)
    assert.deepEqual(await continuations(runId), [])
  })

  await t.test('Factory quota fallback requires the exact frozen model and claims the replacement key', async () => {
    const p = await person('quota-same-model')
    const runId = await factorySubscription(p)
    assert.deepEqual([(await row(runId)).agentDefinition.cliModelSelection, (await row(runId)).agentDefinition.model], ['explicit', 'subscription-model'], 'a local run is frozen with its model, never left to the CLI')
    const chatKey = await keys.addApiKey(pool, p.id, { provider: 'deepseek', apiKey: `fixture-chat-${randomUUID()}` }, { fetch: models(['deepseek-chat']) })
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, chatKey.id, 'deepseek-chat')
    await quotaEnd(p, runId, resetsAt)
    assert.equal((await row(runId)).status, 'paused', 'a different model cannot silently continue the thread')
    assert.equal((await continuations(runId)).length, 0)
    assert.equal((await threadQuotaView(p.id, [runId], runId)).paused?.keyReady, false)
    const same = await addKey(p.id, 'anthropic', ['subscription-model'])
    assert.equal((await threadQuotaView(p.id, [runId], runId)).paused?.keyReady, true)
    const retry = await quota.resumeQuotaPausedRunOnApiKey(p.id, runId)
    const frozen = (await row(retry.runId)).agentDefinition
    assert.deepEqual(frozen.apiKey, { keyId: same.id, model: 'subscription-model' })
    assert.equal(frozen.model, 'subscription-model')
    assert.notEqual(frozen.apiKey.keyId, chatKey.id)
    assert.deepEqual(frozen.agentProfile.targetEntry.source, { kind: 'api_key', keyId: same.id })
    await assertAdopted(retry.runId)
    const response = await claim(p, retry.runId)
    assert.equal(response.status, 200)
    const assignment = await response.json()
    assert.deepEqual([assignment.model, assignment.resumeSessionId, assignment.modelCredential.protocol], [frozen.model, undefined, 'anthropic'])
    const claimed = await row(retry.runId)
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, runId), retry)
    assert.deepEqual(await row(retry.runId), claimed)
  })

  await t.test('a retry after a lost settlement acknowledgement adopts the queued child into Factory', async () => {
    const p = await person('quota-factory-crash'), runId = await factorySubscription(p)
    await quotaEnd(p, runId, resetsAt)
    crashAfterSettlement(p.id, runId)
    assert.equal((await row(runId)).status, 'failed')
    const [child] = await continuations(runId)
    assert.equal(child.status, 'queued')
    await assertAdopted(runId)
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, runId), { runId: child.id })
    await assertAdopted(child.id)
  })

  await t.test('a revoked Factory attempt cannot launch a still-paused source', async () => {
    const p = await person('quota-revoked'), runId = await factorySubscription(p)
    await quotaEnd(p, runId, resetsAt)
    const { store } = (await import('../lib/factory/runtime')).factoryRuntimeForBot(p.botId)
    const { rows: [binding] } = await pool.query('SELECT t.id AS "taskId",t.revision FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1', [runId])
    await store.apply(p.id, binding, randomUUID(), { action: 'revoke', reason: 'Task withdrawn' })
    const paused = await row(runId)
    assert.equal(paused.status, 'paused')
    await failsWith(quota.retryQuotaPausedRun(p.id, runId), 'runNotActive')
    assert.deepEqual(await row(runId), paused)
    assert.deepEqual(await continuations(runId), [])
  })

  await t.test('a local quota retry stays on the fork without displacing the primary task run', async () => {
    const { latestTaskRun } = await import('../lib/thread-dispatch')
    const p = await person('quota-fork')
    await subscribe(p)
    const issueId = await task(p.id, p.workspaceId)
    const primary = await running(p, 'claude_code', undefined, issueId)
    const { runId } = await queueRun(p.id, {
      issueId, agentId: p.agents.claude_code, repo: p.remote, model: 'subscription-model', fork: { parentRunId: primary },
    }, p.botId)
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now() WHERE id=$1`, [runId, `session-${runId}`])
    await quotaEnd(p, runId, null)
    assert.equal((await latestTaskRun(pool, p.id, issueId))?.id, primary)
    const retry = await quota.retryQuotaPausedRun(p.id, runId)
    assert.equal((await latestTaskRun(pool, p.id, issueId))?.id, primary)
    const child = await row(retry.runId)
    assert.equal(child.thread_id, (await row(runId)).thread_id)
    assert.equal(child.threadRelation, 'fork')
  })

  await t.test('(c) setting off: paused with apiKeyAfterQuotaOff even with a key; (d) retry keeps the original credential', async () => {
    const p = await person('quota-off')
    await addKey(p.id, 'anthropic', ['key-model-a'])
    await keys.setApiKeyAfterQuota(pool, p.id, false)
    const { binding } = await subscribe(p)
    const runId = await running(p, 'claude_code')
    await quotaEnd(p, runId, null)
    const paused = await row(runId)
    assert.equal(paused.status, 'paused')
    assert.equal(paused.pauseReason, 'quota_exhausted')
    assert.equal(paused.quotaResetsAt, null)
    const [event] = await events(runId)
    assert.equal(event.kind, 'run_quota_paused')
    assert.equal(event.payload.why, 'apiKeyAfterQuotaOff')
    assert.equal(event.payload.resetsAt, null)
    assert.deepEqual(event.payload.actions, [{ action: 'addApiKey' }, { action: 'retryAfterReset', at: null }])

    const readsBeforeRetry = resourceReads
    const { runId: retryRunId } = await quota.retryQuotaPausedRun(p.id, runId)
    assert.equal(resourceReads - readsBeforeRetry, 1, 'the device continuation validates its locked project placement once')
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, runId), { runId: retryRunId }, 'idempotent')
    assert.equal(resourceReads - readsBeforeRetry, 1, 'replaying the recorded child performs no new placement admission')
    assert.equal((await row(runId)).status, 'failed')
    const [continuation] = await continuations(runId)
    assert.equal(continuation.id, retryRunId)
    assert.equal(continuation.agentDefinition.subscription.bindingId, binding, 'the original subscription')
    assert.equal(continuation.agentDefinition.apiKey, undefined)
    assert.equal((await events(runId)).filter(event => event.kind === 'run_credential_switched').length, 0)
    // If its quota is still out, it pauses again.
    await pool.query(`UPDATE agent_runs SET status='running',"leaseExpiresAt"=now()+interval '5 minutes' WHERE id=$1`, [retryRunId])
    await quotaEnd(p, retryRunId, resetsAt)
    assert.equal((await row(retryRunId)).status, 'paused')
  })

  await t.test('a run already on an API key that hits a rate limit is an ordinary error', async () => {
    const p = await person('quota-key-run')
    const key = await addKey(p.id, 'anthropic', ['key-model-a'])
    await keys.setBotApiKeyChoice(pool, { ownerId: p.id, workspaceId: p.workspaceId }, p.botId, key.id, 'key-model-a')
    const runId = await running(p, 'claude_code', 'key-model-a')
    assert.equal((await row(runId)).agentDefinition.modelSource, 'api_key')
    await quotaEnd(p, runId, resetsAt)
    const ended = await row(runId)
    assert.equal(ended.status, 'failed')
    assert.equal(ended.stopReason, 'error')
    assert.equal((await continuations(runId)).length, 0)
    assert.deepEqual((await events(runId)).map(event => event.kind), ['run_finished'])
  })

  await t.test('stopping a quota-paused run ends it at once', async () => {
    const p = await person('quota-stop')
    const runId = await running(p, 'codex')
    await quotaEnd(p, runId, null)
    const { requestRunStop } = await import('../lib/agent-runs')
    assert.deepEqual(await requestRunStop(p.id, runId), { stoppedRunIds: [runId] })
    const stopped = await row(runId)
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.pauseReason, null)
  })

  /** A real admitted local run with the legacy absence of frozen identity. */
  const legacyPausedBotless = async (p: Person) => {
    const { binding } = await subscribe(p)
    const { runId } = await queueRun(p.id, { issueId: await task(p.id,p.workspaceId), agentId:p.agents.claude_code,
      repo:p.remote,model:'subscription-model',subscriptionBindingId:binding }, null)
    await pool.query(`UPDATE agent_runs SET status='paused',"pauseReason"='quota_exhausted',"stopReason"='quota_exhausted',
      "sessionId"=$2,"worktreePath"='/tmp/quota-tenant-fixture',"startedAt"=now(),"leaseExpiresAt"=NULL,
      "agentDefinition"="agentDefinition"-'executionIdentity' WHERE id=$1`,[runId,`session-${runId}`])
    return row(runId)
  }
  const quotaState = async (ownerId: string) => (await pool.query(`SELECT
    (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id),'[]') FROM agent_runs r WHERE r."userId"=$1) AS runs,
    (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id),'[]') FROM coordinator_events e WHERE e."userId"=$1) AS events,
    (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b."runId"),'[]') FROM computer_run_bindings b WHERE b."ownerId"=$1) AS bindings,
    (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m."runId"),'[]') FROM thread_machines m WHERE m."ownerId"=$1) AS machines,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(w.id,w.kind) ORDER BY w.id),'[]') FROM mikka_workspaces w WHERE w."userId"=$1) AS workspaces`,
  [ownerId])).rows[0]

  await t.test('a botless quota plan uses its persisted shared tenant without creating Personal', async () => {
    const p = await person('quota-shared-scope')
    const other = await seedWorkspace(pool,p.id,[{userId:p.id,role:'admin'}])
    const run = await legacyPausedBotless(p)
    assert.equal(run.workspaceId,p.workspaceId); assert.equal(run.botId,null)
    assert.notEqual(run.workspaceId,other.id)
    const before = await quotaState(p.id)
    const plan = await quota.planQuotaExhausted(pool,run)
    assert.ok(plan)
    assert.equal(plan.workspaceId,p.workspaceId)
    assert.equal(plan.cloud,null)
    assert.deepEqual(await quotaState(p.id),before,'quota planning is read-only and never invents an owner-based tenant')
  })

  await t.test('a legacy botless continuation freezes the bound tenant and refuses a revoked member without effects', async () => {
    const p = await person('quota-legacy-tenant')
    const original = await legacyPausedBotless(p)
    assert.equal(original.agentDefinition.executionIdentity,undefined)
    const before = await quotaState(p.id)
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id])
    try {
      await failsWith(quota.retryQuotaPausedRun(p.id,original.id),'workspaceAccessDenied')
      assert.deepEqual(await quotaState(p.id),before,'failed fresh membership check rolls back the original and writes no continuation or event')
    } finally { await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id]) }
    const result = await quota.retryQuotaPausedRun(p.id,original.id)
    const next = await row(result.runId)
    assert.equal(next.workspaceId,p.workspaceId)
    assert.equal(next.issueId,original.issueId); assert.equal(next.botId,null)
    assert.equal(next.agentDefinition.executionIdentity.workspaceId,p.workspaceId)
    assert.equal(next.agentDefinition.subscription.bindingId,original.agentDefinition.subscription.bindingId)
    assert.equal(next.agentDefinition.apiKey,undefined)
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id,original.id),result)
    assert.equal((await continuations(original.id)).length,1)
  })

  await t.test('unresolved runs and a foreign cloud binding cannot plan or retry quota work', async () => {
    const p = await person('quota-unresolved')
    const original = await legacyPausedBotless(p)
    const other = await seedWorkspace(pool,p.id,[{userId:p.id,role:'admin'}])
    const otherBot = await seedBoundBot(pool,other.id,p.id)
    await pool.query('INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES($1,$2,$3,$4)',
      [original.id,otherBot,other.id,p.id])
    const beforeForeign = await quotaState(p.id)
    try {
      assert.equal(await quota.planQuotaExhausted(pool,await row(original.id)),null)
      assert.equal(await quota.quotaKeyReady(pool,await row(original.id)),false)
      await failsWith(quota.retryQuotaPausedRun(p.id,original.id),'runInvalid')
      assert.deepEqual(await quotaState(p.id),beforeForeign)
    } finally { await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1',[original.id]) }
    const unresolvedId = randomUUID()
    const definition = {...original.agentDefinition}
    delete definition.repositoryAdmission
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","deviceId",status,"pauseReason","stopReason","agentDefinition")
      VALUES($1,$2,$3,$4,'paused','quota_exhausted','quota_exhausted',$5)`,
    [unresolvedId,p.id,p.agents.claude_code,p.deviceId,JSON.stringify(definition)])
    const unresolved = await row(unresolvedId)
    assert.equal(unresolved.workspaceId,null); assert.equal(unresolved.issueId,null); assert.equal(unresolved.botId,null)
    const beforeUnresolved = await quotaState(p.id)
    assert.equal(await quota.planQuotaExhausted(pool,unresolved),null)
    assert.equal(await quota.quotaKeyReady(pool,unresolved),false)
    await failsWith(quota.retryQuotaPausedRun(p.id,unresolvedId),'runInvalid')
    assert.deepEqual(await quotaState(p.id),beforeUnresolved,'pending provenance gains no Personal workspace, continuation or event')
  })

  const readerFor = async (p: Person) => {
    const sessionId = randomUUID()
    await pool.query(`INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt")
      VALUES($1,$2,$3,now()+interval '30 minutes',now(),now())`, [sessionId,p.id,`quota-fixture-${randomUUID()}`])
    return { id:p.id,[tokenWorkspace]:p.workspaceId,[enterprisePrincipal]:{kind:'session' as const,sessionId} }
  }
  const credits = 'anthropic/credits-fixture'
  await t.test('credits recovery replaces legacy routing through the desktop action, device claim and gateway grant', async t => {
    const p = await person('quota-credits')
    const runId = await factorySubscription(p)
    await quotaEnd(p, runId, resetsAt)
    await addKey(p.id, 'anthropic', [credits])
    const { agentDefinition } = await row(runId)
    const entry = agentDefinition.agentProfile.targetEntry
    agentDefinition.modelDispatch = { mode: 'preference', entry, effort: 'high', serviceTier: 'fast', pro: true, cyberAccessProgram: 'daybreak_blue',
      routing: { version: 2, model: entry.model, harness: entry.harness, tier: 'light', required: 'light', reason: 'difficulty_fit', effort: 'low' } }
    agentDefinition.definitionDigest = workerDefinitionDigest(agentDefinition)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, JSON.stringify(agentDefinition)])
    const offers = [credits]
    gatewayCatalog(t, offers)
    const reader = await readerFor(p)
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { withDesktopReadSession } = await import('../lib/desktop-rpc/session')
    const { resumeQuotaPausedRunOnCredits } = await import('../app/actions/agents')
    const request = new Request('https://mikka.test/api/desktop/rpc', { headers: { 'x-mikka-workspace-id': p.workspaceId } })
    const { rows: [user] } = await pool.query('SELECT id,name,email FROM "user" WHERE id=$1', [p.id])
    const result = await runRequestScope(createRequestScope(request), () => withDesktopReadSession(
      { user, session: { id: reader[enterprisePrincipal].sessionId } },
      { fresh: true, refresh: assert.fail }, () => resumeQuotaPausedRunOnCredits(runId, credits)))
    const frozen = (await row(result.runId)).agentDefinition
    assert.deepEqual(frozen.modelDispatch, { mode: 'picked', entry: { id: `credits:claude_code:${credits}`, harness: 'claude_code', model: credits, source: { kind: 'credits' } } })
    assert.deepEqual(frozen.agentProfile, { ...agentDefinition.agentProfile, targetEntry: frozen.modelDispatch.entry })
    assert.deepEqual([frozen.modelSource, frozen.cliModelSelection, frozen.credits, frozen.subscription, frozen.apiKey], ['credits', 'explicit', { model: credits }, undefined, undefined])
    assert.equal(frozen.definitionDigest, workerDefinitionDigest(frozen))
    offers.length = 0
    assert.deepEqual(await quota.resumeQuotaPausedRunOnCredits(p.id, runId, credits), result)
    assert.equal((await continuations(runId)).length, 1)
    await assertAdopted(result.runId)
    const response = await claim(p, result.runId)
    assert.equal(response.status, 200)
    const assignment = await response.json()
    assert.deepEqual([assignment.model, assignment.continuesRunId, assignment.requireWorktreeContinuation], [credits, runId, true])
    assert.deepEqual([assignment.resumeSessionId, assignment.effort, assignment.serviceTier], [undefined, undefined, undefined])
    const { verifyGatewayToken } = await import('../lib/model-gateway/token')
    const grant = await verifyGatewayToken(pool, assignment.modelCredential.key)
    assert.deepEqual(grant, { runId: result.runId, ownerId: p.id, workspaceId: p.workspaceId, harness: 'claude_code', model: credits, source: { kind: 'credits' } })
  })

  await t.test('withdrawn or disabled credits leave the pause untouched and bulk recovery isolates incompatible Profile effort', async t => {
    const p = await person('quota-credits-bulk')
    const { connection } = await subscribe(p)
    const blocked = await running(p, 'claude_code'), runId = await running(p, 'codex')
    await quotaEnd(p, blocked, resetsAt)
    await quotaEnd(p, runId, resetsAt)
    const { agentDefinition } = await row(blocked)
    const { parseAgentProfile, agentProfileDigest, AgentProfileStore } = await import('../lib/factory/agent-profile')
    const scope = { ownerId: p.id, workspaceId: p.workspaceId }
    const definition = parseAgentProfile({ name: 'Historical role', effort: 'high' }), digest = agentProfileDigest(definition, [])
    const profile = await new AgentProfileStore(pool).create(scope, definition)
    t.after(async () => { await pool.query('DELETE FROM factory_agent_profiles WHERE id=$1', [profile.id]) })
    await pool.query('UPDATE factory_agent_profiles SET definition=$2,digest=$3 WHERE id=$1', [profile.id, definition, digest])
    agentDefinition.agentProfile = { definition, digest, effort: definition.effort, profileId: profile.id, source: 'explicit', reason: 'explicit',
      version: profile.version, scope, skills: [], name: definition.name, instructions: '',
      targetEntry: { id: randomUUID(), harness: 'claude_code', model: 'subscription-model', source: { kind: 'subscription', connectionId: connection } } }
    agentDefinition.definitionDigest = workerDefinitionDigest(agentDefinition)
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [blocked, JSON.stringify(agentDefinition)])
    await addKey(p.id, 'anthropic', [agentDefinition.model])
    await failsWith(quota.resumeQuotaPausedRunOnApiKey(p.id, blocked), 'apiKeyNotFound')
    const before = await quotaState(p.id), offers = ['anthropic/other-offer']
    const gateway = gatewayCatalog(t, offers)
    const resume = () => quota.resumeQuotaPausedRunOnCredits(p.id, runId, credits)
    await failsWith(resume(), 'executionModelUnknown')
    offers.push(credits)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [p.id])
    await failsWith(resume(), 'executionModelUnknown')
    assert.deepEqual(await quotaState(p.id), before)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=true WHERE id=$1', [p.id])
    await failsWith(quota.resumeQuotaPausedRunOnCredits(p.id, blocked, credits), 'executionModelUnknown')
    const { resumeAllQuotaPausedOnCredits } = await import('../app/actions/agents')
    const reader = await readerFor(p)
    gateway.mock.resetCalls()
    assert.deepEqual(await actAs({ ...reader, [tokenWorkspace]: randomUUID() }, () => resumeAllQuotaPausedOnCredits(credits)), [])
    assert.equal(gateway.mock.callCount(), 0)
    const results = await actAs(reader, () => resumeAllQuotaPausedOnCredits(credits))
    assert.equal(gateway.mock.callCount(), 1, 'one catalog read for the whole bulk switch')
    const [child] = await continuations(runId)
    assert.deepEqual(results, [{ runId: blocked, continued: null }, { runId, continued: child.id }])
    assert.deepEqual(await continuations(blocked), [])
    assert.equal((await row(blocked)).status, 'paused')
  })

  async function bounded<T>(work: Promise<T>, label: string, milliseconds = 5000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try { return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),milliseconds)})]) }
    finally { if (timer) clearTimeout(timer) }
  }
  async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
    const until = Date.now()+4000
    while (!await check()) {
      if (Date.now()>=until) throw new Error(label)
      await new Promise(resolve=>setTimeout(resolve,10))
    }
  }
  /** The real WS writer owns its only connection, then needs APP. A quota
   * operation waiting for WS must not retain APP and close the pool cycle. */
  async function behindWorkspaceWriter<T>(p: Person, begin: () => Promise<T>, between?: () => Promise<void>): Promise<T> {
    assert.equal(appPool.options.max,1); assert.equal(workspacePool.options.max,1)
    const writer = await workspacePool.connect()
    let work: Promise<T> | undefined
    try {
      await writer.query('BEGIN')
      await writer.query('UPDATE mikka_workspace_members SET role=role WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id])
      work = begin()
      void work.catch(()=>undefined)
      await Promise.race([
        waitFor(()=>workspacePool.waitingCount===1,'quota did not wait for the authoritative WS connection'),
        work.then(()=>{throw new Error('quota finished before the workspace writer released its lease')}),
      ])
      await bounded(appPool.query('SELECT 1 AS available'),'quota held APP while waiting for WS',2000)
      await between?.()
    } finally {
      await writer.query('ROLLBACK'); writer.release()
      if (work) await bounded(work.then(()=>undefined,()=>undefined),'quota did not settle after WS was released')
    }
    assert.ok(work)
    return work
  }

  await t.test('quota retry leaves APP available behind a real WS writer with one connection per pool', {timeout:15000}, async () => {
    const p = await person('quota-one-pool')
    const original = await legacyPausedBotless(p)
    const reader = await readerFor(p)
    const result = await behindWorkspaceWriter(p,()=>actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id)))
    const child = await row(result.runId)
    assert.equal(child.workspaceId,p.workspaceId)
    assert.equal(child.agentDefinition.executionIdentity.workspaceId,p.workspaceId)
    assert.equal((await row(original.id)).status,'failed')
    assert.deepEqual(await actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id)),result)
    assert.equal((await continuations(original.id)).length,1)
  })

  await t.test('quota retries borrow only the selected tenant and reject another tenant or an ambient APP owner without effects', {timeout:15000}, async () => {
    const p = await person('quota-selected-lease')
    const original = await legacyPausedBotless(p)
    const other = await seedWorkspace(pool,p.id,[{userId:p.id,role:'admin'}])
    const reader = await readerFor(p)
    const before = await quotaState(p.id)
    await failsWith(actAs({...reader,[tokenWorkspace]:other.id},()=>quota.retryQuotaPausedRun(p.id,original.id)),'runNotFound')
    assert.deepEqual(await quotaState(p.id),before)
    const { withDatabaseClient } = await import('../lib/db')
    const client = await appPool.connect()
    try {
      await client.query('BEGIN')
      await failsWith(withDatabaseClient(client,()=>actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id))),'executionAccountUnavailable')
      await client.query('ROLLBACK')
    } finally { client.release() }
    assert.deepEqual(await quotaState(p.id),before)
    const result = await bounded(actAs(reader,()=>withTaskWorkspace(reader,p.workspaceId,()=>quota.retryQuotaPausedRun(p.id,original.id))),
      'an exact outer WS lease must be reused without a second checkout')
    assert.equal((await row(result.runId)).workspaceId,p.workspaceId)
    assert.equal((await continuations(original.id)).length,1)
  })

  await t.test('quota membership lease survives the real APP commit and blocks suspension until then', {timeout:20000}, async () => {
    const p = await person('quota-membership-commit'), runId = await factorySubscription(p)
    await quotaEnd(p, runId, resetsAt)
    const original = await row(runId)
    const reader = await readerFor(p)
    const appPid = Number((await appPool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const workspacePid = Number((await workspacePool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const blocker = await pool.connect(), revoker = await pool.connect()
    let resumed: Promise<{runId:string}> | undefined, suspended: Promise<unknown> | undefined
    try {
      await blocker.query('BEGIN')
      const blockerPid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      await blocker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE',[original.id])
      resumed = actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id))
      void resumed.catch(()=>undefined)
      await waitFor(async()=>Boolean((await pool.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked',[blockerPid,appPid])).rows[0].blocked),
        'quota never held WS while awaiting the source Run')
      const available = await blocker.query(`SELECT t.id FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id
        WHERE a."runId"=$1 FOR UPDATE OF t SKIP LOCKED`, [original.id])
      assert.equal(available.rowCount, 0, 'the Factory task must already be locked while the APP client waits for the source')
      await revoker.query('BEGIN')
      const revokerPid = Number((await revoker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
      suspended = revoker.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id])
      void suspended.catch(()=>undefined)
      await waitFor(async()=>Boolean((await pool.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked',[workspacePid,revokerPid])).rows[0].blocked),
        'membership suspension was not blocked by the quota WS lease')
      await blocker.query('ROLLBACK')
      const result = await bounded(resumed,'quota did not commit after its Run lock was released')
      await bounded(suspended,'suspension did not resume after quota committed')
      await revoker.query('COMMIT')
      await assertAdopted(result.runId)
      assert.equal((await row(result.runId)).workspaceId,p.workspaceId)
      assert.equal((await continuations(original.id)).length,1)
      const committed = await quotaState(p.id)
      await failsWith(actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id)),'workspaceAccessDenied')
      assert.deepEqual(await quotaState(p.id),committed,'even an idempotent replay is denied after member suspension')
    } finally {
      await blocker.query('ROLLBACK')
      await revoker.query('ROLLBACK')
      blocker.release(); revoker.release()
      if (resumed) await bounded(resumed.then(()=>undefined,()=>undefined),'quota cleanup did not settle')
      if (suspended) await bounded(suspended.then(()=>undefined,()=>undefined),'membership cleanup did not settle')
      await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id])
    }
  })

  const starts: string[] = []
  t.mock.module('workflow/api', { namedExports: { start: async (_: unknown, [, child]: [unknown, string]) => { starts.push(child) } } })

  const cloudPlacement = async (p: Person, connectionId: string) => {
    cloudWorkspaces.push(p.workspaceId)
    await pool.query('INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,\'pro\',\'cloud\') ON CONFLICT DO NOTHING', [p.workspaceId])
    // Cloud admission requires the requester's own runtime account even when
    // the test never starts a VM or calls the provider.
    const sealed = sealSecret('synthetic-quota-e2b-fixture', userE2bKeyAad(p.id))
    await pool.query('INSERT INTO user_e2b_keys ("userId",ciphertext,iv,"keyVersion",last4) VALUES ($1,$2,$3,$4,\'test\')',
      [p.id,sealed.ciphertext,sealed.iv,sealed.keyVersion])
    // Production metadata registration allocates no VM and makes no provider call.
    const { ensureBotCloudRuntime } = await import('../lib/computer/auto-runtime')
    const runtime = await ensureBotCloudRuntime(pool, { userId: p.id, workspaceId: p.workspaceId }, p.botId, { harness: 'claude_code' })
    assert.ok(runtime)
    assert.equal((await pool.query('SELECT 1 FROM byos_bindings WHERE "consumerId"=$1', [runtime.agentId])).rowCount, 0)
    const { bindAgentToConnection } = await import('../lib/model-dispatch')
    const subscriptionBindingId = await bindAgentToConnection(pool, { ownerId: p.id, workspaceId: p.workspaceId }, runtime.agentId, runtime.harness, connectionId, 'subscription-model')
    const { ensureDeviceRepository } = await import('../lib/device-repositories')
    const repository = await ensureDeviceRepository(p.id, runtime.deviceId, p.remote)
    return { agentId: runtime.agentId, deviceRepoId: repository.id, subscriptionBindingId }
  }

  const pausedCloud = async (p: Person, fork = false) => {
    const { connection } = await subscribe(p)
    const { queueCloudRun } = await import('../lib/computer/queue-run')
    const actor = { userId: p.id, workspaceId: p.workspaceId }
    const input = {
      botId: p.botId, issueId: await task(p.id, p.workspaceId), ...await cloudPlacement(p, connection),
      title: 'Quota tenant continuation', body: 'Synthetic metadata-only continuation.', model: 'subscription-model', readOnly: true, withoutBot: true,
    }
    const forkParentRunId = fork ? (await queueCloudRun(pool, actor, input)).runId : undefined
    const { runId } = await queueCloudRun(pool, actor, { ...input, forkParentRunId })
    await pool.query(`UPDATE agent_runs SET status='paused',"pauseReason"='quota_exhausted',"stopReason"='quota_exhausted',
      "sessionId"=$2,"startedAt"=now(),"leaseExpiresAt"=NULL WHERE id=$1`,[runId,`quota-cloud-${runId}`])
    const paused = await row(runId)
    assert.equal(paused.agentDefinition.subscription.bindingId, input.subscriptionBindingId)
    assert.equal(paused.workspaceId,p.workspaceId)
    assert.equal(paused.agentDefinition.executionIdentity.workspaceId,p.workspaceId)
    assert.equal(paused.agentDefinition.executionIdentity.billingAccount.model.kind,'subscription')
    assert.deepEqual(paused.agentDefinition.executionIdentity.billingAccount.runtime,
      {kind:'e2b',ownerId:p.id,resourceId:p.id,amount:'provider_unknown'})
    return paused
  }

  await t.test('cloud quota rereads changed binding after WS wait and denied automatic fallback writes no event', {timeout:20000}, async () => {
    const p = await person('quota-cloud-fresh-source')
    const original = await pausedCloud(p)
    const reader = await readerFor(p)
    const other = await seedWorkspace(pool,p.id,[{userId:p.id,role:'admin'}])
    const otherBot = await seedBoundBot(pool,other.id,p.id)
    const before = await quotaState(p.id)
    await failsWith(behindWorkspaceWriter(p,()=>actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id)),
      ()=>pool.query('UPDATE computer_run_bindings SET "workspaceId"=$2,"botId"=$3 WHERE "runId"=$1',[original.id,other.id,otherBot]).then(()=>undefined)),
    'runInvalid')
    assert.equal((await continuations(original.id)).length,0)
    assert.deepEqual(await events(original.id),[])
    await pool.query('UPDATE computer_run_bindings SET "workspaceId"=$2,"botId"=$3 WHERE "runId"=$1',[original.id,p.workspaceId,p.botId])
    assert.deepEqual(await quotaState(p.id),before,'the rejected queue changes no run or event; only the fixture changed its binding')
    await addKey(p.id,'anthropic',['subscription-model'])
    const plan = await quota.planQuotaExhausted(pool,await row(original.id))
    assert.ok(plan?.key && plan.cloud)
    const deniedState = await quotaState(p.id)
    await actAs({...reader,[tokenWorkspace]:other.id},()=>quota.continueCloudQuotaRun(original,plan,null))
    assert.deepEqual(await quotaState(p.id),deniedState,'the automatic catch path cannot bypass an explicit tenant denial')
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id])
    try {
      await actAs(reader,()=>quota.continueCloudQuotaRun(original,plan,null))
      assert.deepEqual(await quotaState(p.id),deniedState,'revoked membership writes neither a child nor a fallback notification')
    } finally { await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',[p.workspaceId,p.id]) }
    const { changeEnabledModels } = await import('../lib/enabled-models')
    await changeEnabledModels(pool, { ownerId: p.id, workspaceId: p.workspaceId }, plan.key.keyId, { kind: 'model', modelId: 'subscription-model', enabled: false })
    await addKey(p.id, 'anthropic', ['subscription-model'])
    await quota.continueCloudQuotaRun(original, plan, resetsAt)
    assert.deepEqual(await continuations(original.id), [], 'automatic recovery cannot silently choose a different key')
    assert.deepEqual((await events(original.id)).map(e => [e.kind, e.payload.why]), [['run_quota_paused', 'noApiKey']])
  })

  await t.test('cloud quota retry waits for WS without retaining APP, freezes its persisted tenant and keeps one child', {timeout:20000}, async () => {
    const p = await person('quota-cloud-one-pool')
    const original = await pausedCloud(p, true)
    const reader = await readerFor(p)
    let networkCalls = 0
    const network = t.mock.method(globalThis,'fetch',async()=>{networkCalls++;throw new Error('No provider call belongs in quota queue admission')})
    try {
      // Admission gets one APP slot. The machine provider separately records
      // its sandbox while its provisioning connection remains checked out.
      machines.beforeNextCreate(async () => { appPool.options.max = 2 })
      const { runId: childId } = await behindWorkspaceWriter(p,()=>actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id)))
      const child = await row(childId)
      assert.deepEqual(starts, [childId])
      assert.equal((await row(original.id)).status, 'failed')
      const { latestTaskRun } = await import('../lib/thread-dispatch')
      assert.equal((await latestTaskRun(pool, p.id, original.issueId))?.id, original.parentRunId)
      assert.equal(child.thread_id, original.thread_id)
      assert.equal(child.threadRelation, 'fork')
      assert.equal(child.workspaceId,p.workspaceId)
      assert.equal(child.agentDefinition.executionIdentity.workspaceId,p.workspaceId)
      assert.equal(child.retryOf,original.id); assert.equal(child.issueId,original.issueId); assert.equal(child.botId,null)
      assert.ok(child.prompt.includes('## This run continues after a usage limit'))
      assert.equal(threadPromptView(child.prompt,child.promptTaskStart,child.promptTaskLength).task.includes('## This run continues after a usage limit'),false)
      assert.equal(child.agentDefinition.subscription.bindingId,original.agentDefinition.subscription.bindingId)
      assert.deepEqual(await bounded(actAs(reader,()=>withTaskWorkspace(reader,p.workspaceId,()=>quota.retryQuotaPausedRun(p.id,original.id))),
        'cloud retry failed to borrow the active WS lease'), { runId: childId })
      assert.deepEqual(starts, [childId])
      assert.equal((await continuations(original.id)).length,1)
      assert.equal(networkCalls,0,'this covers real PG admission, not a provider VM or model run')
    } finally {
      network.mock.restore()
      appPool.options.max = 1
      if (appPool.totalCount > 1) (await appPool.connect()).release(true)
    }
  })

  await t.test('the cloud quota lock checks current eligibility, pins credits over a duplicate key and replays the same child', async t => {
    const p = await person('quota-cloud-credits')
    const original = await pausedCloud(p), reader = await readerFor(p)
    await addKey(p.id, 'anthropic', [credits])
    gatewayCatalog(t, [credits])
    const queue = () => actAs(reader, () => quota.resumeQuotaPausedRunOnCredits(p.id, original.id, credits))
    const before = await quotaState(p.id)
    await failsWith(behindWorkspaceWriter(p, queue, async () => {
      await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [p.id])
    }), 'executionModelUnknown')
    assert.deepEqual(await quotaState(p.id), before)
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=true WHERE id=$1', [p.id])
    appPool.options.max = 3
    const child = await row((await queue()).runId), frozen = child.agentDefinition
    assert.deepEqual([frozen.modelSource, frozen.credits, frozen.modelDispatch.entry.source, frozen.apiKey, frozen.subscription],
      ['credits', { model: credits }, { kind: 'credits' }, undefined, undefined])
    assert.equal(frozen.definitionDigest, workerDefinitionDigest(frozen))
    assert.equal(frozen.executionIdentity.billingAccount.model.kind, 'native_login')
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [p.id])
    assert.deepEqual(await queue(), { runId: child.id })
    assert.deepEqual(await events(original.id), [])
    assert.equal((await continuations(original.id)).length, 1)
  })

  await t.test('a Factory review receipt recovers a paused source and replays after adoption cleared retryOf', async () => {
    const p = await person('quota-review')
    const first = await row(await factorySubscription(p))
    const { store } = (await import('../lib/factory/runtime')).factoryRuntimeForBot(p.botId)
    const { factoryBinding, createFactoryDispatch } = await import('../lib/factory/dispatch')
    const { resourceBoundDispatchConstructor } = await import('./helpers/factory-resource-boundary')
    const { queueCloudRun } = await import('../lib/computer/queue-run')
    const { rows: [task] } = await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1', [first.id])
    const sha = 'c'.repeat(40), environment = `device:${p.deviceId}`
    await pool.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"finishedAt"=now(),report=$2 WHERE id=$1`,
      [first.id, { ...emptyRunReport('Completed candidate'), sourceCommit: sha, publish: { commit: sha }, verify: { status: 'passed' } }])
    await (await import('./helpers/factory-visual-evidence')).addFactoryVisualEvidence(pool, first.id)
    let state = await store.apply(p.id, factoryBinding(task), randomUUID(), { action: 'candidate', runId: first.id,
      candidate: { sha, repository: p.remote, environment, scope: `issue:${first.issueId}` } })
    state = await store.apply(p.id, factoryBinding(state.task), randomUUID(), { action: 'finish', status: 'passed', reason: 'Candidate ready',
      evidence: [{ artifact: `run-report:${first.id}`, kind: 'report', runId: first.id, sessionId: first.sessionId,
        candidateId: state.task.candidateId, sha, environment, recordedAt: new Date().toISOString() }], output: {} })
    state = await store.apply(p.id, factoryBinding(state.task), randomUUID(), { action: 'advance', stage: 'review', reason: 'Independent review' })
    const { subscriptionBindingId, ...placement } = await cloudPlacement(p, first.agentDefinition.agentProfile.targetEntry.source.connectionId)
    const dispatch = resourceBoundDispatchConstructor(createFactoryDispatch)(appPool, store, (tx, owner, input, bot, context) =>
      queueCloudRun(appPool, { userId: owner, workspaceId: p.workspaceId }, {
        ...input, botId: bot!, title: 'Review', body: 'Inspect the candidate.', readOnly: true, model: first.agentDefinition.model, subscriptionBindingId,
      }, tx, context))
    const runId = await start(await dispatch(p.id, { binding: factoryBinding(state.task), ...placement }))
    assert.equal((await row(runId)).agentDefinition.subscription.bindingId, subscriptionBindingId)
    await quotaEnd(p, runId, resetsAt)
    crashAfterSettlement(p.id, runId)
    const [queued] = await continuations(runId), child = { runId: queued.id }, before = starts.length
    await (await import('../lib/run-completion-effects')).reconcileFactoryAfterCompletion(appPool, p.id, runId)
    await assertAdopted(child.runId)
    assert.equal((await row(child.runId)).retryOf, null)
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, runId), child)
    assert.deepEqual(starts.slice(before), [child.runId])
    // Recreate the old interruption after Factory adopted its independent check.
    await pool.query(`UPDATE agent_runs SET status='paused',"pauseReason"='quota_exhausted',"finishedAt"=NULL WHERE id=$1`, [runId])
    assert.deepEqual(await quota.resumeQuotaPausedRunOnApiKey(p.id, runId), child)
    assert.equal((await row(runId)).status, 'failed')
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, runId), child)
    assert.deepEqual(await continuations(runId), [])
    assert.deepEqual(starts.slice(before), [child.runId])
  })

  await t.test('a retry after the cloud settlement commit starts only the unanswered task allocation', async () => {
    const p = await person('quota-cloud-crash'), run = await pausedCloud(p)
    crashAfterSettlement(p.id, run.id)
    assert.equal((await row(run.id)).status, 'failed')
    const [child] = await continuations(run.id)
    const machine = async () => (await pool.query('SELECT state,"sandboxId","operationId" FROM thread_machines WHERE "runId"=$1', [child.id])).rows[0]
    const pending = await machine(), before = starts.length
    assert.deepEqual([child.status, pending.state, pending.sandboxId], ['queued', 'starting', null])
    const retry = () => quota.resumeQuotaPausedRunOnApiKey(p.id, run.id)
    const creating = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    machines.beforeNextCreate(async () => { creating.resolve(); await release.promise })
    workspacePool.options.max = 2
    const launching = retry()
    try {
      await bounded(creating.promise, 'the pending machine never reserved its provider operation')
      const reserved = await machine()
      assert.deepEqual(await bounded(retry(), 'replay attempted to take over a live provider operation'), { runId: child.id })
      assert.deepEqual(await machine(), reserved)
    } finally {
      release.resolve()
      workspacePool.options.max = 1
      assert.deepEqual(await launching, { runId: child.id })
    }
    const running = await machine()
    assert.equal(running.state, 'running')
    assert.deepEqual(await retry(), { runId: child.id })
    assert.deepEqual(await machine(), running)
    assert.deepEqual(starts.slice(before), [child.id])
    assert.deepEqual(await events(run.id), [])
  })

  await t.test('a changed cloud binding or stopped child prevents startup from a delayed quota receipt', async () => {
    const p = await person('quota-cloud-stopped'), run = await pausedCloud(p)
    crashAfterSettlement(p.id, run.id)
    const [child] = await continuations(run.id), before = starts.length
    const changeBinding = (botId: string) => pool.query('UPDATE computer_run_bindings SET "botId"=$2 WHERE "runId"=$1', [run.id, botId])
    await changeBinding(await seedBoundBot(pool, p.workspaceId, p.id))
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, run.id), { runId: child.id })
    assert.equal(starts.length, before, 'a different Bot cannot authorize the original machine')
    await changeBinding(p.botId)
    await (await import('../lib/agent-runs')).requestRunStop(p.id, child.id)
    const stopped = await row(child.id)
    assert.ok(stopped.stopRequestedAt || stopped.status === 'stopped')
    assert.deepEqual(await quota.retryQuotaPausedRun(p.id, run.id), { runId: child.id })
    assert.deepEqual(await row(child.id), stopped)
    assert.equal(starts.length, before)
  })

  await t.test('a repeated worker completion recovers the cloud handoff on its committed key', async () => {
    const p = await person('quota-publish-crash'), run = await pausedCloud(p)
    const key = await addKey(p.id, 'anthropic', ['subscription-model'])
    await pool.query('UPDATE agent_runs SET "pauseReason"=NULL,"stopReason"=NULL WHERE id=$1', [run.id])
    await start({ runId: run.id })
    crashAfterSettlement(p.id, run.id, true)
    const [child] = await continuations(run.id), before = starts.length
    assert.equal(child.agentDefinition.apiKey.keyId, key.id)
    assert.equal((await row(run.id)).status, 'failed')
    await persistRunCompletion(p.id, run.id, { stopReason: 'error', report: emptyRunReport('Unrelated late completion') })
    assert.equal(starts.length, before)
    await quotaEnd(p, run.id, null)
    await quotaEnd(p, run.id, null)
    assert.deepEqual(starts.slice(before), [child.id])
    assert.deepEqual((await events(run.id)).map(event => event.payload.to?.keyId), [key.id])
  })

  // Old hosts could commit a cloud child before ending its source.
  for (const previous of ['subscription', 'credits', 'api_key'] as const) await t.test(`an interrupted ${previous} child wins over a different quota choice`, async t => {
    const p = await person(`quota-cloud-interrupted-${previous}`)
    const original = await pausedCloud(p)
    const key = previous === 'api_key' ? await addKey(p.id, 'anthropic', ['subscription-model']) : null
    const { queueCloudRun } = await import('../lib/computer/queue-run')
    const child = await queueCloudRun(pool, { userId: p.id, workspaceId: p.workspaceId }, {
      botId: p.botId, issueId: original.issueId, agentId: original.agentId, deviceRepoId: original.deviceRepoId,
      title: 'Quota tenant continuation', body: '', readOnly: true, withoutBot: true, retry: { attempt: original.attempt },
      ...(previous === 'subscription' ? { threadRunId: original.id, model: 'subscription-model', subscriptionBindingId: original.agentDefinition.subscription.bindingId }
        : key ? { frozenSourceRunId: original.id, model: 'subscription-model', apiKeyId: key.id }
          : { frozenSourceRunId: original.id, model: credits, modelDispatch: { mode: 'picked', entry: {
            id: randomUUID(), harness: 'claude_code', model: credits, source: { kind: 'credits' } } } }),
    })
    assert.equal((await row(child.runId)).agentDefinition.modelSource, previous)
    if (key) {
      const { changeEnabledModels } = await import('../lib/enabled-models')
      await changeEnabledModels(pool, { ownerId: p.id, workspaceId: p.workspaceId }, key.id, { kind: 'model', modelId: 'subscription-model', enabled: false })
      gatewayCatalog(t, ['anthropic/other-offer'])
      assert.deepEqual(await quota.resumeQuotaPausedRunOnCredits(p.id, original.id, credits), child)
      const recorded = await events(original.id)
      assert.deepEqual(recorded.map(event => event.kind), ['run_credential_switched'])
      assert.deepEqual(recorded[0].payload.to, { kind: 'api_key', keyId: key.id, provider: 'anthropic', name: null, last4: key.last4, model: 'subscription-model' })
      assert.equal(recorded[0].payload.retryRunId, child.runId)
      assert.deepEqual(await quota.resumeQuotaPausedRunOnApiKey(p.id, original.id), child)
      assert.deepEqual(await events(original.id), recorded)
    } else {
      await addKey(p.id, 'anthropic', ['subscription-model'])
      assert.deepEqual(await quota.resumeQuotaPausedRunOnApiKey(p.id, original.id), child)
      assert.deepEqual(await events(original.id), [])
    }
    assert.equal((await row(original.id)).status, 'failed')
    assert.equal((await continuations(original.id)).length, 1)
  })

  await t.test('automatic and manual cloud recovery serialize before the parent lock and launch just once', async () => {
    const p = await person('quota-cloud-overlap')
    const original = await pausedCloud(p)
    const key = await addKey(p.id, 'anthropic', ['subscription-model'])
    const plan = await quota.planQuotaExhausted(pool, original)
    assert.ok(plan?.key && plan.cloud)
    const blocker = await pool.connect(), before = starts.length
    workspacePool.options.max = 2
    try {
      await blocker.query('BEGIN')
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid FROM agent_runs WHERE id=$1 FOR UPDATE', [original.id])
      const automatic = quota.continueCloudQuotaRun(original, plan, null)
      const waiting = async (other: boolean) => Boolean((await pool.query(`SELECT 1 FROM pg_locks l
        WHERE l.locktype='advisory' AND l.granted AND $1=ANY(pg_blocking_pids(l.pid))
          AND (NOT $2 OR EXISTS (SELECT 1 FROM pg_locks w WHERE NOT w.granted AND w.locktype='advisory' AND l.pid=ANY(pg_blocking_pids(w.pid))))`,
      [pid, other])).rowCount)
      await waitFor(() => waiting(false), 'the owner must hold computer policy while blocked at the parent')
      const manual = quota.retryQuotaPausedRun(p.id, original.id)
      await waitFor(() => waiting(true), 'the other request must wait on the same policy lock')
      await blocker.query('ROLLBACK')
      const [, child] = await Promise.all([automatic, manual])
      assert.deepEqual(starts.slice(before), [child.runId])
      assert.equal((await continuations(original.id)).length, 1)
      assert.equal((await row(original.id)).status, 'failed')
      assert.equal((await row(child.runId)).agentDefinition.apiKey.keyId, key.id)
      assert.deepEqual((await events(original.id)).map(event => event.payload.retryRunId), [child.runId])
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
      workspacePool.options.max = 1
    }
  })

  await t.test('cloud quota rolls back the child when either final validation or the parent update fails', {timeout:15000}, async () => {
    const p = await person('quota-cloud-owner-rollback')
    const original = await pausedCloud(p), reader = await readerFor(p)
    const repository = (await pool.query('SELECT "remoteUrl" FROM device_repos WHERE id=$1',[original.deviceRepoId])).rows[0]
    assert.ok(repository.remoteUrl,'exercise the real ensureDeviceRepository branch inside the quota transaction')
    const before = await quotaState(p.id)
    const name = 'quota_owner_rollback_'+randomUUID().replaceAll('-','')
    await pool.query(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."retryOf"='${original.id}'::uuid OR NEW.id='${original.id}'::uuid THEN
          RAISE EXCEPTION 'synthetic final quota validation failure' USING ERRCODE='P0001';
        END IF;
        RETURN NEW;
      END $$`)
    try {
      await pool.query(`CREATE TRIGGER "${name}" BEFORE UPDATE OF "agentDefinition" ON agent_runs FOR EACH ROW EXECUTE FUNCTION "${name}"()`)
      const { ActionFailureError, runAction } = await import('../lib/action-error')
      const retry = () => actAs(reader, () => quota.retryQuotaPausedRun(p.id, original.id))
      await assert.rejects(retry, (error: unknown) => {
        assert.ok(error instanceof ActionFailureError)
        assert.equal(error.code, 'runInvalid')
        assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(error)), 'cause'), false)
        const underlying = error.cause instanceof Error && error.cause.cause ? error.cause.cause : error.cause
        assert.equal((underlying as { code?: string } | undefined)?.code, 'P0001')
        return true
      })
      await pool.query(`CREATE OR REPLACE TRIGGER "${name}" BEFORE UPDATE OF status ON agent_runs FOR EACH ROW EXECUTE FUNCTION "${name}"()`)
      assert.deepEqual(await runAction(retry), { error: 'runInvalid', params: undefined })
      assert.deepEqual(await quotaState(p.id),before,'run, binding, machine and notification writes must roll back together')
      await addKey(p.id, 'anthropic', ['subscription-model'])
      const plan = await quota.planQuotaExhausted(pool, original)
      assert.ok(plan?.key && plan.cloud)
      await quota.continueCloudQuotaRun(original, plan, null)
      assert.deepEqual(await continuations(original.id), [])
      assert.deepEqual(await row(original.id), original)
      assert.deepEqual((await events(original.id)).map(event => event.kind), ['run_quota_paused'])
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS "${name}" ON agent_runs`)
      await pool.query(`DROP FUNCTION "${name}"()`)
    }
    const { runId: child } = await actAs(reader,()=>quota.retryQuotaPausedRun(p.id,original.id))
    assert.equal((await row(child)).workspaceId,p.workspaceId)
    assert.equal((await continuations(original.id)).length,1,'a clean retry creates the single continuation')
  })
})
