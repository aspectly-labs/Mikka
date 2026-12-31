import { observePoolCommits } from './db/commit-effects'
import { seedBoundBot, seedIssue, seedPersonalWorkspace } from '../tests/support/workspace-admin-db'
import { ALLOWED_MODEL, seedAllowedModel } from '../tests/support/allowed-model'
import { measured } from '../tests/helpers/read-metrics'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { Pool, type PoolClient, type TransactionStatus } from 'pg'
import { orderMigrations } from '../scripts/migration-order.mjs'
import { isE2eTarget, E2E_DB_RULE } from '../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../tests/support/drop-test-database'
import { freezeWorkerDefinition } from './agent-kit/worker'
import { DEFAULT_AGENT_DEFINITION } from './agent-kit/builtin'
import { makeSnapshot } from './agent-kit/definition'
import { personalWorkerMailboxScopeMatches } from './personal-mailbox-capability'
import { overrideDeploymentSwitch } from './deployment-switches'
import { freezeExecutionIdentity, ExecutionIdentityError } from './execution-identity'
import { createExecutionClaim } from '../tests/helpers/factory-execution-claim'
import { sealSecret } from './secrets/crypto'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(isE2eTarget(url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail('REQUIRE_DB=1 needs an isolated E2E_DATABASE_URL')

test('real claim, MCP tools, key disclosure and artifacts enforce the frozen execution identity', { skip: !url, timeout: 180_000 }, async t => {
  const admin = new Pool({ connectionString: url, max: 1 })
  const database = `execution_identity_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!); target.pathname = `/${database}`
  const databaseUrl = target.toString()
  const pool = new Pool({ connectionString: databaseUrl, max: 5 })
  observePoolCommits(pool)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  const previous = { MIKKA_DATABASE_URL: process.env.MIKKA_DATABASE_URL, DATABASE_URL: process.env.DATABASE_URL, E2B_API_KEY: process.env.E2B_API_KEY }
  Object.assign(process.env, { MIKKA_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl })
  try {
    const directory = new URL('../drizzle/', import.meta.url)
    for (const migration of orderMigrations((await readdir(directory)).filter(name => name.endsWith('.sql')))) await pool.query(await readFile(new URL(migration, directory), 'utf8'))
    await pool.query(await readFile(new URL('20261103220200_execution_identity_provenance.sql', directory), 'utf8'))
    let writer: PoolClient | undefined
    const responseStatuses: TransactionStatus[] = []
    mock.module('@/lib/server-runtime/server', { namedExports: { after() { responseStatuses.push(writer?.getTransactionStatus() ?? null) } } })
    const { issueRunToken, verifyRunToken } = await import('./mcp/worker')
    const { validateRunApiKey } = await import('./model-api-keys')
    const { authorizeRunApp } = await import('./run-app-mcp')
    const { submitArtifact, readArtifact } = await import('./artifacts/store')
    appPool = (await import('./db')).pool; workspacePool = (await import('./workspace-db')).workspacePool
    const requester = 'requester', other = 'other', resourceOwner = 'resource-owner'
    for (const user of [requester, other, resourceOwner]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [user, `${user}@example.invalid`])
    const workspace = randomUUID(), bot = randomUUID(), device = randomUUID(), agent = randomUUID(), issue = randomUUID(), ownKey = randomUUID(), workspaceKey = randomUUID(), teammateKey = randomUUID(), runId = randomUUID()
    await pool.query('INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,\'Identity fixture\')', [workspace, requester])
    await pool.query('INSERT INTO mikka_workspace_entitlements("workspaceId",plan,source) VALUES($1,\'pro\',\'cloud\')', [workspace])
    for (const user of [requester, other, resourceOwner]) await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$3,\'member\',\'active\')', [workspace, user, `${user}@example.invalid`])
    await seedBoundBot(pool, workspace, requester, { id: bot, name: 'Identity fixture' })
    await pool.query('INSERT INTO devices(id,"ownerId",name) VALUES($1,$2,\'Identity fixture\')', [device, requester])
    await pool.query('INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,\'Identity fixture\',\'codex\',$3)', [agent, requester, device])
    await pool.query('INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority) VALUES($1,$2,$3,\'Identity fixture\',\'{"type":"doc","content":[]}\',\'doing\',\'normal\')', [issue, requester, workspace])
    const env = { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') }
    for (const [id, owner] of [[ownKey, requester], [teammateKey, resourceOwner]]) {
      const sealed = sealSecret(`synthetic-${owner}-not-a-real-secret`, ['model_api_key', id, owner].join('\0'), env)
      await pool.query('INSERT INTO model_api_keys(id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models) VALUES($1,$2,\'openai\',\'openai\',$3,$4,$5,\'test\',\'["example-model"]\')', [id, owner, sealed.ciphertext, sealed.iv, sealed.keyVersion])
    }
    // Decision 2026-11-27-1740: the workspace's own key, added by a member, sealed to the workspace.
    const workspaceSealed = sealSecret('synthetic-workspace-not-a-real-secret', ['model_api_key_workspace', workspaceKey, workspace].join('\0'), env)
    await pool.query('INSERT INTO model_api_keys(id,"workspaceId","addedBy",provider,protocol,ciphertext,iv,"keyVersion",last4,models) VALUES($1,$2,$3,\'openai\',\'openai\',$4,$5,$6,\'test\',\'["example-model"]\')',
      [workspaceKey, workspace, resourceOwner, workspaceSealed.ciphertext, workspaceSealed.iv, workspaceSealed.keyVersion])
    const borrowed = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'Task', parent: null, executionId: null, model: 'example-model', apiKey: { keyId: teammateKey, model: 'example-model' } })
    await assert.rejects(() => freezeExecutionIdentity(pool, { userId: requester, botId: bot, deviceId: device, agentDefinition: borrowed }, pool), ExecutionIdentityError, 'another member\'s personal key never serves the requester')
    const definition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'Task', parent: null, executionId: null, model: 'example-model', apiKey: { keyId: workspaceKey, model: 'example-model' } })
    definition.executionIdentity = await freezeExecutionIdentity(pool, { userId: requester, botId: bot, deviceId: device, agentDefinition: definition }, pool)
    await pool.query('INSERT INTO agent_runs(id,"userId","botId","deviceId","agentId","issueId",status,"agentDefinition","workspaceId") VALUES($1,$2,$3,$4,$5,$6,\'queued\',$7,$8)', [runId, requester, bot, device, agent, issue, JSON.stringify(definition), workspace])
    const claim = createExecutionClaim(pool, async () => true)
    const lease = () => new Date(Date.now() + 300_000).toISOString()
    const { token } = await issueRunToken({ id: runId, userId: requester })
    const auth = () => verifyRunToken(new Request('http://127.0.0.1/mikka/api/mcp'), token)
    const reset = () => pool.query('UPDATE agent_runs SET status=\'queued\',"stopRequestedAt"=NULL WHERE id=$1', [runId])

    await t.test('the workspace key charges the workspace, while Gmail and runtime retain the requester', async () => {
      assert.equal((await claim(requester, device, runId, lease())).length, 1)
      const credential = await validateRunApiKey(pool, runId, workspaceKey)
      assert.equal(credential.ownerId, workspace)
      assert.deepEqual(definition.executionIdentity!.resourceBindings.find(binding => binding.kind === 'api_key'), { kind: 'api_key', id: workspaceKey, ownerId: workspace, access: 'workspace', workspaceId: workspace })
      const verified = await auth(); assert.ok(verified)
      let appUser = ''
      const scope = await authorizeRunApp(verified, 'gmail', async user => { appUser = user; return ['gmail'] })
      assert.equal(scope?.userId, requester); assert.equal(appUser, requester)
      assert.equal(definition.executionIdentity!.billingAccount.model.ownerId, workspace)
      assert.equal(definition.executionIdentity!.billingAccount.runtime.ownerId, requester)
      await assert.rejects(() => validateRunApiKey(pool, runId, ownKey), /apiKeyNotFound/)
    })
    await t.test('a key no longer the workspace\'s blocks the next claim, token use and key read even without stop propagation', async () => {
      await reset(); await pool.query('UPDATE model_api_keys SET "workspaceId"=$2 WHERE id=$1', [workspaceKey, randomUUID()])
      await assert.rejects(() => claim(requester, device, runId, lease()), ExecutionIdentityError)
      assert.equal(await auth(), undefined)
      await assert.rejects(() => validateRunApiKey(pool, runId, workspaceKey), /apiKeyNotFound/)
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status, 'queued')
      await pool.query('UPDATE model_api_keys SET "workspaceId"=$2 WHERE id=$1', [workspaceKey, workspace])
    })
    await t.test('the member who added the workspace key leaving does not take it away', async () => {
      await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace, resourceOwner])
      assert.ok(await auth())
      assert.equal((await validateRunApiKey(pool, runId, workspaceKey)).ownerId, workspace)
      await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace, resourceOwner])
    })
    for (const user of [requester]) await t.test(`suspending ${user} blocks an existing tool token and dispatch`, async () => {
      await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace, user])
      assert.equal(await auth(), undefined)
      await assert.rejects(() => claim(requester, device, runId, lease()), ExecutionIdentityError)
      await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [workspace, user])
    })
    await t.test('changing the Bot owner or device owner cannot silently transfer a run', async () => {
      await pool.query('UPDATE bots SET "ownerId"=$2 WHERE id=$1', [bot, other]); assert.equal(await auth(), undefined)
      await pool.query('UPDATE bots SET "ownerId"=$2 WHERE id=$1', [bot, requester])
      await pool.query('UPDATE devices SET "ownerId"=$2 WHERE id=$1', [device, other]); assert.equal(await auth(), undefined)
      await pool.query('UPDATE devices SET "ownerId"=$2 WHERE id=$1', [device, requester])
    })
    await t.test('artifact versions retain provenance and remain private to their actual output owner', async () => {
      await claim(requester, device, runId, lease())
      const result = await submitArtifact({ userId: requester, runId, botId: bot, issueId: issue, authorName: 'Codex' }, { title: 'Private result', kind: 'markdown', content: 'Synthetic fixture' })
      assert.ok(!('error' in result)); if ('error' in result) return
      const { rows: [version] } = await pool.query('SELECT "executionIdentity" FROM artifact_versions WHERE "artifactId"=$1', [result.artifactId])
      assert.deepEqual(version.executionIdentity, definition.executionIdentity)
      assert.ok(await readArtifact(requester, result.artifactId))
      assert.equal(await readArtifact(other, result.artifactId), null)
      await assert.rejects(() => submitArtifact({ userId: other, runId, issueId: issue, authorName: 'Codex' }, { title: 'Wrong owner', kind: 'markdown', content: 'Synthetic' }), ExecutionIdentityError)
    })
    await t.test('local dispatch freezes the task subscription and principal with or without mailbox access', async t => {
      const { queueRun } = await import('./agent-runs')
      const { SubscriptionRepository } = await import('./subscription-repository')
      const subscriptions = new SubscriptionRepository(pool)
      const { connectionId } = await seedAllowedModel(pool, requester, { workspaceId: workspace, deviceIds: [device] })
      const binding = await subscriptions.bind(requester, workspace, agent, connectionId, 1, 'codex_cli', ALLOWED_MODEL)
      // A newer binding for the same Agent must not override the task's workspace.
      const personal = await seedAllowedModel(pool, requester, { workspaceId: await seedPersonalWorkspace(pool, requester) })
      await subscriptions.bind(requester, personal.workspaceId, agent, personal.connectionId, 1, 'codex_cli', ALLOWED_MODEL)
      const unowned = await seedBoundBot(pool, workspace, other)
      const snapshot = makeSnapshot(randomUUID(), 1, { ...DEFAULT_AGENT_DEFINITION, tools: ['mailbox_inbox'] }, 'HOST', { harness: 'ai_sdk', model: 'synthetic' })
      const execution = { id: randomUUID(), status: 'running' as const, snapshot }
      overrideDeploymentSwitch('byos', true)
      t.after(() => overrideDeploymentSwitch('byos', undefined))
      t.after(() => overrideDeploymentSwitch('personalMailbox', undefined))
      for (const [botId, enabled] of [[bot, true], [null, true], [bot, false]] as const) {
        overrideDeploymentSwitch('personalMailbox', enabled)
        const issueId = await seedIssue(pool, requester, workspace, { registered: true })
        const input = { issueId, agentId: agent, repo: 'https://github.com/example/fixture.git', model: ALLOWED_MODEL }
        if (botId) {
          await assert.rejects(measured(() => queueRun(requester, input, unowned, execution),
            sql => assert.doesNotMatch(sql, /\binsert\s+into\s+"?agent_runs\b/i)), { code: 'botNotFound' })
          assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1', [issueId])).rowCount, 0)
        }
        let workspaceReads = 0
        const { value: queued } = await measured(() => queueRun(requester, input, botId, execution), sql => {
          if (/^\s*select\s+"workspaceId"\s+from\s+"?bots"?\s/i.test(sql) && !/for\s+share/i.test(sql)) workspaceReads++
        })
        const { rows: [run] } = await pool.query('SELECT * FROM agent_runs WHERE id=$1', [queued.runId])
        assert.partialDeepStrictEqual(run, {
          userId: requester, workspaceId: workspace, botId, issueId, agentId: agent, deviceId: device, status: 'queued',
          agentDefinition: {
            harness: 'codex', model: ALLOWED_MODEL, modelSource: 'subscription', parent: { executionId: execution.id },
            subscription: { bindingId: binding, modelId: ALLOWED_MODEL, route: 'codex_cli' },
            repositoryAdmission: { userId: requester, deviceId: device, remoteUrl: input.repo },
            executionIdentity: { requester, executionPrincipal: requester, outputOwner: requester, workspaceId: workspace, botId, botOwner: botId ? requester : null,
              billingAccount: { model: { kind: 'subscription', ownerId: requester, resourceId: binding } } },
          },
        })
        if (enabled) {
          assert.equal(personalWorkerMailboxScopeMatches('codex', run.agentDefinition, { botId, workspaceId: workspace }), true)
          assert.deepEqual(run.agentDefinition.mailbox.tools, ['mailbox_inbox'])
        } else {
          assert.equal(run.agentDefinition.mailbox, undefined)
          assert.equal(workspaceReads, 1, 'only the ownership check reads the Bot workspace before admission')
        }
      }
    })
    await t.test('cloud dispatch and quota continuation retain the authorized principal', async t => {
      const { queueCloudRun } = await import('./computer/queue-run')
      const { resumeQuotaPausedRunOnApiKey } = await import('./run-quota')
      t.mock.module('workflow/api', { namedExports: { start: async () => ({ runId: 'synthetic-workflow' }) } })
      const { claimCloudRun } = await import('./computer/claim')
      const { revalidateExecutionIdentity } = await import('./execution-identity')
      const { fakeThreadMachines } = await import('../tests/support/thread-machine-fake')
      const cloudDevice = randomUUID(), cloudAgent = randomUUID(), cloudRepo = randomUUID(), cloudIssue = randomUUID(), connection = randomUUID(), binding = randomUUID()
      const harnesses = [{ harness: 'codex', installed: true, subscriptionBroker: true, toolApproval: true, models: ['gpt-5'] }]
      await pool.query('INSERT INTO devices(id,"ownerId",name,kind,harnesses) VALUES($1,$2,\'Parent cloud\',\'cloud\',$3)', [cloudDevice, requester, JSON.stringify(harnesses)])
      await pool.query('INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,\'Cloud quota fixture\',\'codex\',$3)', [cloudAgent, requester, cloudDevice])
      await pool.query('INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl","baseBranch") VALUES($1,$2,$3,\'v2/github.com/example/identity-quota\',\'https://github.com/example/identity-quota.git\',\'main\')', [cloudRepo, requester, cloudDevice])
      await pool.query('INSERT INTO cloud_machines("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady") VALUES($1,$2,$3,\'synthetic-parent\',$4,\'running\',true)', [workspace, requester, randomUUID(), cloudDevice])
      await pool.query('INSERT INTO bot_desktops("botId","workspaceId","ownerId",display) VALUES($1,$2,$3,1)', [bot, workspace, requester])
      await pool.query('INSERT INTO bot_cloud_runtimes("botId","workspaceId","ownerId",harness,"agentId","repoId") VALUES($1,$2,$3,\'codex\',$4,$5)', [bot, workspace, requester, cloudAgent, cloudRepo])
      await pool.query('INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority) VALUES($1,$2,$3,\'Cloud quota\',\'{"type":"doc","attrs":{"mikka":{"number":1163}},"content":[]}\',\'doing\',\'normal\')', [cloudIssue, requester, workspace])
      await pool.query('INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog") VALUES($1,$2,$3,\'codex\',\'connected\',1,\'synthetic\',$4,\'synthetic\',$5)', [connection, requester, workspace, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] })])
      await pool.query('INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES($1,$2,$3,$4,$5,1,\'codex_cli\',\'gpt-5\')', [binding, requester, workspace, cloudAgent, connection])
      await pool.query('UPDATE model_api_keys SET models=\'["gpt-5"]\' WHERE id=$1', [ownKey])
      // A person can explicitly choose company-paid compute for this one task.
      // Exercise the real queue and repository leases before configuring the E2B fixture.
      await t.test('sponsored selection, run ownership, expiry, stop and revocation', async () => {
        const { readSponsoredTaskGrant, withSponsoredTaskGrant, releaseGrant } = await import('./cloud-computer/sponsored-task')
        const taskId = randomUUID(), eventId = randomUUID()
        const actor = { userId: requester, workspaceId: workspace }
        await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority)
          VALUES($1,$2,$3,'Sponsored fixture','{"type":"doc","content":[]}','doing','normal')`, [taskId, requester, workspace])
        await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
          VALUES($1,$2,$3,$4,'user_message',$5,'{"taskDestination":{"kind":"cloud","provider":"cloudflare"}}',now())`,
        [eventId, requester, bot, taskId, 'sponsored:'+eventId])
        const input = { botId: bot, issueId: taskId, agentId: cloudAgent, deviceRepoId: cloudRepo, sourceEventId: eventId,
          title: 'Sponsored task', body: '', model: 'gpt-5', subscriptionBindingId: binding }
        const oldCohort = process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED
        const oldToken = process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN
        try {
          process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = 'synthetic-test-only'
          process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED = '1'
          await assert.rejects(() => queueCloudRun(pool, actor, input))
          delete process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED
          const { runId: sponsored } = await queueCloudRun(pool, actor, input)
          const { bindCloudWorkerFixture } = await import('../tests/support/cloud-worker-admission')
          await bindCloudWorkerFixture(pool, { userId: requester, issueId: taskId, botId: bot, runId: sponsored })
          const machines = await import('./cloud-computer/thread-machines')
          const originalOrigin = process.env.MIKKA_CLOUD_WORKER_URL
          try {
            process.env.MIKKA_CLOUD_WORKER_URL = 'http://untrusted.invalid'
            let calls = 0
            const provider = { create: async () => {calls++;throw Error('wrong provider')}, connect: async () => {calls++;throw Error('wrong provider')}, kill: async () => {calls++} }
            await assert.rejects(() => machines.ensureThreadMachine(pool, actor, sponsored, provider), /Cloudflare task machine unavailable/)
            assert.equal(calls, 0, 'a failed sponsored preflight never tries a personal E2B key')
          } finally {
            if(originalOrigin === undefined) delete process.env.MIKKA_CLOUD_WORKER_URL
            else process.env.MIKKA_CLOUD_WORKER_URL = originalOrigin
          }
          const op = randomUUID(), leaseId = randomUUID()
          await pool.query(`UPDATE thread_machines SET "operationId"=$2,"workerLeaseId"=$3,"workerLeaseUntil"=now()+interval '4 minutes',
            lifecycle=lifecycle||jsonb_build_object('portableCompute',true,'sponsoredUntil',now()+interval '4 minutes') WHERE "runId"=$1`, [sponsored, op, leaseId])
          const admitted = await withSponsoredTaskGrant(pool, actor, sponsored, async g=>g)
          assert.equal(admitted.runId, sponsored)
          assert.equal(admitted.taskId, taskId)
          assert.equal(admitted.operationId, op)
          assert.equal(admitted.repositoryKey, 'v2/github.com/example/identity-quota')
          const { run } = await readSponsoredTaskGrant(pool, actor, sponsored)
          assert.equal(run.agentDefinition.executionIdentity?.billingAccount.runtime.kind, 'cloudflare_sponsored')
          assert.equal(run.agentDefinition.executionIdentity?.billingAccount.model.kind, 'subscription')
          for (const scope of [{ ...actor, userId: other }, { ...actor, workspaceId: randomUUID() }]) {
            await assert.rejects(() => readSponsoredTaskGrant(pool, scope, sponsored))
          }
          await assert.rejects(() => readSponsoredTaskGrant(pool, actor, randomUUID()))
          await pool.query(`UPDATE byos_connections SET paused=true WHERE id=$1`, [connection])
          await assert.rejects(() => withSponsoredTaskGrant(pool,actor,sponsored,async()=>assert.fail('revoked subscription reached provider')), ExecutionIdentityError)
          await pool.query(`UPDATE byos_connections SET paused=false WHERE id=$1`, [connection])
          await pool.query(`UPDATE coordinator_events SET "deliveredAt"=null WHERE id=$1`, [eventId])
          await assert.rejects(() => withSponsoredTaskGrant(pool,actor,sponsored,async()=>assert.fail('withdrawn event reached provider')), /unavailable/)
          await pool.query(`UPDATE coordinator_events SET "deliveredAt"=now() WHERE id=$1`, [eventId])
          await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredUntil',now()-interval '1 minute') WHERE "runId"=$1`, [sponsored])
          await assert.rejects(() => readSponsoredTaskGrant(pool, actor, sponsored))
          await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredUntil',now()+interval '1 minute') WHERE "runId"=$1`, [sponsored])
          await pool.query(`UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1`, [sponsored])
          await assert.rejects(() => readSponsoredTaskGrant(pool, actor, sponsored))
          await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||jsonb_build_object('sponsoredRepositoryKey',$2::text)
            WHERE "runId"=$1`, [sponsored,admitted.repositoryKey])
          const cleanup = await pool.connect()
          try {
            await cleanup.query('BEGIN')
            await cleanup.query('UPDATE device_repos SET "remoteUrl"=NULL WHERE id=$1', [cloudRepo])
            assert.deepEqual(await releaseGrant(cleanup, actor, sponsored, op), {...admitted, expiresAt:0})
            await assert.rejects(releaseGrant(cleanup, {...actor, userId:other}, sponsored, op))
            await assert.rejects(releaseGrant(cleanup, actor, sponsored, randomUUID()))
          } finally { await cleanup.query('ROLLBACK'); cleanup.release() }

        } finally {
          if (oldCohort === undefined) delete process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED
          else process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED = oldCohort
          if (oldToken === undefined) delete process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN
          else process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = oldToken
        }
      })
      process.env.E2B_API_KEY = 'synthetic-execution-identity-fixture'
      const machines = await fakeThreadMachines(pool, harnesses)
      try {
        const actor = { userId: requester, workspaceId: workspace }
        const source = await queueCloudRun(pool, actor, { botId: bot, issueId: cloudIssue, agentId: cloudAgent, deviceRepoId: cloudRepo, title: 'Cloud quota', body: '', model: 'gpt-5', subscriptionBindingId: binding })
        const { bindCloudWorkerFixture } = await import('../tests/support/cloud-worker-admission')
        await bindCloudWorkerFixture(pool, { userId: requester, issueId: cloudIssue, botId: bot, runId: source.runId })
        const scheduled = (await pool.query('SELECT "workspaceId","agentDefinition" FROM agent_runs WHERE id=$1', [source.runId])).rows[0]
        assert.equal(scheduled.workspaceId, workspace)
        assert.equal(scheduled.agentDefinition.subscription?.bindingId, binding)
        assert.equal(scheduled.agentDefinition.apiKey, undefined, 'the quota source starts on its subscribed model, before any API-key continuation')
        const originalChild = await machines.start(actor, source.runId)
        await pool.query('UPDATE agent_runs SET status=\'paused\',"pauseReason"=\'quota_exhausted\',"stopReason"=\'quota_exhausted\',"startedAt"=now(),"leaseExpiresAt"=NULL WHERE id=$1', [source.runId])
        const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [source.runId])).rows[0]
        assert.equal(original.agentDefinition.executionIdentity.resourceBindings[0].id, originalChild.deviceId)
        const resume = () => resumeQuotaPausedRunOnApiKey(requester, source.runId, ownKey)
        // The key's catalogue refresh listed a new model. It remains disabled until the owner enables it.
        await assert.rejects(resume(), { code: 'apiKeyNotFound' })
        await (await import('./enabled-models')).changeEnabledModels(pool, { ownerId: requester, workspaceId: workspace }, ownKey,
          { kind: 'model', modelId: original.agentDefinition.model, enabled: true })
        // An ended old sandbox makes the existing provider path create the next child.
        await pool.query(`UPDATE thread_machines SET state='ended',"endedAt"=now() WHERE "runId"=$1`, [source.runId])
        let queued: typeof original
        machines.beforeNextCreate(async () => {
          queued = (await pool.query('SELECT * FROM agent_runs WHERE "retryOf"=$1', [source.runId])).rows[0]
          await revalidateExecutionIdentity(pool, queued, pool)
        })
        const { runId: nextId } = await resume()
        assert.equal(queued.id, nextId)
        assert.equal(queued.deviceId, cloudDevice)
        assert.equal(queued.agentDefinition.executionIdentity.resourceBindings[0].id, cloudDevice)
        assert.equal(queued.agentDefinition.repositoryAdmission.deviceId, cloudDevice)
        assert.equal(queued.agentDefinition.executionIdentity.billingAccount.model.resourceId, ownKey)
        const nextChild = (await pool.query('SELECT "deviceId" FROM thread_machines WHERE "runId"=$1', [nextId])).rows[0]
        assert.notEqual(nextChild.deviceId, originalChild.deviceId)
        const moved = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [nextId])).rows[0]
        assert.equal(moved.agentDefinition.executionIdentity.resourceBindings[0].id, nextChild.deviceId)
        assert.equal(moved.agentDefinition.executionIdentity.requester, requester)
        assert.equal(moved.agentDefinition.executionIdentity.outputOwner, requester)
        await revalidateExecutionIdentity(pool, moved, pool)
        await validateRunApiKey(pool, nextId, ownKey)
        assert.ok(await claimCloudRun(pool, actor, nextId, nextChild.deviceId, new Date(lease()), null, undefined, undefined, false))
        await t.test('cloud queue commits the chosen worker, parent and mailbox scope only for authorized checkouts', async t => {
          const { saveWorkspaceRepositoryPolicy } = await import('./project-resources/store')
          const gitlab = randomUUID(), desktop = randomUUID(), repositoryKey = 'v2/gitlab.com/example/review'
          await pool.query(`INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl","baseBranch")
            VALUES($1,$2,$3,$4,'https://gitlab.com/example/review.git','trunk'),($5,$2,$3,'/workspace',NULL,'main')`,
          [gitlab, requester, cloudDevice, repositoryKey, desktop])
          await pool.query('UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "agentId"=$1', [cloudAgent, desktop])
          const { rows: [{ environmentId }] } = await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [bot])
          const snapshot = makeSnapshot(randomUUID(), 2, { ...DEFAULT_AGENT_DEFINITION, tools: ['mailbox_inbox'] }, 'HOST', { harness: 'ai_sdk', model: 'synthetic' })
          const execution = { id: randomUUID(), status: 'running' as const, snapshot }
          const input = { botId: bot, agentId: cloudAgent, title: 'Review', body: '', model: 'gpt-5' }
          let checkouts = 0
          const acquired = (client: PoolClient) => { writer = client; checkouts++ }
          pool.on('acquire', acquired)
          overrideDeploymentSwitch('personalMailbox', true)
          t.after(() => {
            pool.off('acquire', acquired)
            overrideDeploymentSwitch('personalMailbox', undefined)
            overrideDeploymentSwitch('agentKit', undefined)
          })
          const checkQueue = async (deviceRepoId: string, key: string | null, baseBranch: string, policyRevision: number) => {
            const issueId = await seedIssue(pool, requester, workspace)
            // The payload's workspace cannot select the mailbox namespace.
            const request = { ...input, issueId, deviceRepoId, execution, subscriptionBindingId: binding, idempotencyKey: randomUUID(), workspaceId: randomUUID() }
            const before = responseStatuses.length
            const queued = await queueCloudRun(pool, actor, request)
            assert.equal(pool.idleCount, pool.totalCount)
            assert.ok(responseStatuses.length > before, 'the successful dispatch schedules response work')
            assert.ok(responseStatuses.slice(before).every(status => status === 'I'), 'response work waits for COMMIT')
            const { rows: [run] } = await pool.query(`SELECT r.*, t.environment_id, m.state, m."snapshotId", m."issueId" AS "machineIssue",
                p."runId" AS publication, r.xmin=t.xmin AND r.xmin=b.xmin AND r.xmin=m.xmin AS atomic
              FROM agent_runs r JOIN threads t ON t.id=r.thread_id AND t.kind='work' AND t.issue_id=r."issueId"
                AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId" AND t.bot_id=r."botId"
              JOIN computer_run_bindings b ON b."runId"=r.id AND b."workspaceId"=r."workspaceId" AND b."ownerId"=r."userId" AND b."botId"=r."botId"
              JOIN thread_machines m ON m."runId"=r.id AND m."workspaceId"=r."workspaceId" AND m."ownerId"=r."userId" AND m."botId"=r."botId"
              LEFT JOIN run_publications p ON p."runId"=r.id WHERE r.id=$1`, [queued.runId])
            assert.partialDeepStrictEqual(run, {
              id: queued.runId, workspaceId: workspace, userId: requester, botId: bot, issueId, agentId: cloudAgent, deviceId: cloudDevice,
              deviceRepoId, baseBranch, status: 'queued', kind: 'implement', origin: 'web', originRef: null, promptTaskStart: 0,
              environment_id: environmentId, state: 'starting', snapshotId: 'pending', machineIssue: null, publication: null, atomic: true,
              agentDefinition: {
                harness: 'codex', model: 'gpt-5', cliModelSelection: 'explicit', modelSource: 'subscription',
                subscription: { bindingId: binding, modelId: 'gpt-5', route: 'codex_cli' },
                parent: { executionId: execution.id, revisionId: snapshot.revisionId, revision: 2, definitionDigest: snapshot.definitionDigest },
                projectExecution: { version: 1, workspaceId: workspace, projectId: null, projectRevision: null, policyRevision,
                  repositoryKey: key, baseBranch, environment: { id: environmentId } },
                executionIdentity: { requester, workspaceId: workspace, botId: bot, botOwner: requester,
                  billingAccount: { model: { kind: 'subscription', ownerId: requester, resourceId: binding } } },
              },
            })
            assert.equal(run.agentDefinition.repositoryAdmission, undefined)
            assert.equal(personalWorkerMailboxScopeMatches('codex', run.agentDefinition, { botId: bot, workspaceId: workspace }), true)
            assert.deepEqual(run.agentDefinition.mailbox.tools, ['mailbox_inbox'])
            return { request, queued, threadId: run.thread_id }
          }

          const { request, queued: first, threadId } = await checkQueue(gitlab, repositoryKey, 'trunk', 0)
          const committed = responseStatuses.length
          assert.deepEqual(await queueCloudRun(pool, actor, request), first)
          await assert.rejects(queueCloudRun(pool, actor, { ...request, execution: { ...execution, id: randomUUID() } }),
            { status: 409, message: 'Task request changed' })
          assert.equal(writer?.getTransactionStatus(), 'I')
          assert.equal(pool.idleCount, pool.totalCount)
          await assert.rejects(queueCloudRun(pool, actor, { ...request, idempotencyKey: randomUUID(), model: 'example-model' }),
            { status: 409, message: 'Bot subscription unavailable' })
          assert.equal(responseStatuses.length, committed)

          await pool.query(`UPDATE mikka_workspace_members SET role='admin' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace, other])
          await saveWorkspaceRepositoryPolicy(other, { workspaceId: workspace, revision: 0, mode: 'restricted', repositoryKeys: [] })
          const reads = checkouts
          await assert.rejects(queueCloudRun(pool, actor, { ...request, idempotencyKey: randomUUID() }), { code: 'projectRepositoryDenied' })
          assert.equal(checkouts, reads + 1, 'policy denial permits only the scoped checkout preflight')
          assert.equal(responseStatuses.length, committed)
          const { rows } = await pool.query(`SELECT r.id, t.id AS thread, r."agentDefinition"->'parent'->>'executionId' AS parent
            FROM threads t FULL JOIN agent_runs r ON r.thread_id=t.id
            WHERE t.issue_id=$1 OR r."issueId"=$1`, [request.issueId])
          assert.deepEqual(rows, [{ id: first.runId, thread: threadId, parent: execution.id }])
          await checkQueue(desktop, null, 'main', 1)

          overrideDeploymentSwitch('agentKit', false)
          const { RunModelMissingError } = await import('./computer/run-model')
          const beforeInvalid = checkouts
          for (const model of ['auto', '', undefined]) {
            await assert.rejects(queueCloudRun(pool, actor, { ...request, model: model as string, threadRunId: first.runId }),
              error => error instanceof RunModelMissingError && error.threadId === first.runId && Boolean(error.runId))
          }
          assert.equal(checkouts, beforeInvalid, 'missing cloud models fail before any database checkout or replay')
          const bare = await queueCloudRun(pool, actor, { ...input, issueId: await seedIssue(pool, requester, workspace), deviceRepoId: desktop })
          const { rows: [unversioned] } = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [bare.runId])
          assert.partialDeepStrictEqual(unversioned.agentDefinition, {
            parent: null, harness: 'codex', cliModelSelection: 'explicit', model: 'gpt-5', modelSource: 'subscription',
            subscription: { bindingId: binding, modelId: 'gpt-5', route: 'codex_cli' },
          })
        })
      } finally { machines.restore() }
    })
    await t.test('preexisting runs keep the legacy own-resource path without fabricated history', async () => {
      await pool.query('UPDATE agent_runs SET "agentDefinition"=NULL WHERE id=$1', [runId])
      assert.ok(await auth())
      await assert.rejects(() => validateRunApiKey(pool, runId, workspaceKey), /apiKeyNotFound/)
      assert.equal((await validateRunApiKey(pool, runId, ownKey)).ownerId, requester)
    })
  } finally {
    mock.restoreAll()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await (await import('./builtin-gateway/runtime')).builtinGateway()?.stop()
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
  }
})
