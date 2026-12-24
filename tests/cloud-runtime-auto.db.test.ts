// A person's own E2B key is enough for cloud runs: with 运行位置 云端 (decision 2026-11-02-1400), a bot with
// no cloud runtime gets one when a run is dispatched, once. No key: never the cloud. MIKKA_CLOUD_COMPUTER_TASKS=0 turns it off. Real PostgreSQL;
// only the E2B calls (waking the computer, starting its worker, creating each thread's own
// machine) and the start of the thread machine's lifecycle workflow are replaced;
// Coordinator wakes are observed without running a separate inbox consumer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import type { Pool as PgPool, PoolClient } from 'pg'
import type { StartOptions } from 'workflow/api'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedPersonalWorkspace } from './support/workspace-admin-db'
import { connectGitHub, githubAppStub, recordPushGrant } from './support/github-app-stub'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { fakeWorkflowRuntime } from './support/fake-workflow'
import { wakeTokens } from '../lib/workflow-wake-tokens'
import { tokenWorkspace } from '../lib/tokens/principal'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import { addFactoryVisualEvidence } from './helpers/factory-visual-evidence'

mock.module('@/lib/intl/i18n-server',{namedExports:{getLocale:async()=> 'en',getTranslations:async()=> (key:string)=> key}})
mock.module('@/lib/server-runtime/headers',{namedExports:{cookies:async()=>({get:()=>undefined}),headers:async()=>new Headers()}})
let httpOwner: string | null = null
let httpWorkspace: string | undefined
mock.module(new URL('../lib/api-auth.ts',import.meta.url).href,{namedExports:{auth:{api:{getSession:async()=>httpOwner?{user:{id:httpOwner,email:`${httpOwner}@example.test`,name:"Fixture owner",[tokenWorkspace]:httpWorkspace}}:null}},apiWorkspaceAllowed:()=>true}})

const harnesses = [{ harness: 'codex', installed: true, subscriptionBroker: true, computerBroker: true }]

test('cloud runs: the bot runtime is created on dispatch, once; the kill switch falls back to the card', { skip: !dbUrl }, async t => {
  const savedEdition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'community'
  t.after(() => {
    if (savedEdition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = savedEdition
  })
  delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
  process.env.MIKKA_BYOS_ENABLED = '1'
  const coordinator = await isolateCoordinatorWakes(t)
  // Every cloud thread runs on its own thread machine; its lifecycle workflow is not started here.
  let clock = fakeWorkflowRuntime(Date.now())
  mock.module('workflow', { namedExports: { ...await import('workflow'),
    sleep: (at: Date | number | string) => clock.exports.sleep(at),
    createHook: <T>(options: { token: string }) => clock.exports.createHook<T>(options),
  } })
  const maintained: string[] = []
  const machineSteps = new URL('../workflows/thread-machine/steps.ts', import.meta.url)
  mock.module(machineSteps.href, { namedExports: { ...await import(machineSteps.href),
    maintainThreadMachine: async (_actor: unknown, id: string) => { maintained.push(id); return false },
  } })
  const waitFor = async (ready: () => boolean, label: string) => {
    for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(ready(), label)
  }
  let lifecycleStarts = 0
  const stageHandoffs: [{userId:string;workspaceId:string},string|null,string][] = []
  const { start: realWorkflowStart } = await import('workflow/api')
  const workflowRuntime = await import('workflow/runtime')
  let handoffWorld = {} as Awaited<ReturnType<typeof workflowRuntime.getWorld>>
  mock.module('workflow/runtime', { namedExports: { ...workflowRuntime, getWorld: async () => handoffWorld } })
  let stageTransport: ((args: typeof stageHandoffs[number], options?: Pick<StartOptions, 'world'>) => Promise<void>) | undefined
  mock.module('workflow/api', { namedExports: { start: async (workflow: { name: string }, args: unknown[], options?: Pick<StartOptions, 'world'>) => {
    lifecycleStarts++
    if (workflow.name === 'factoryCloudStageHandoff') {
      const handoff = args as typeof stageHandoffs[number]
      stageHandoffs.push(handoff)
      await stageTransport?.(handoff, options)
    }
    return { runId: 'synthetic-workflow' }
  } } })
  // No Decision call selects a Profile any more (decision 2026-11-15-1630);
  // an unexpected one fails loudly instead of reaching a real provider.
  mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: {
    invokeDecision: async (purpose: string) => { assert.fail(`unexpected Decision call: ${purpose}`) },
  } })
  const { DatabaseError, Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const threadMachines = await fakeThreadMachines(pool, [{ harness: 'codex', installed: true, subscriptionBroker: true, toolApproval: true }])
  // The person's live authorized repository list, as GitHub would answer their own token.
  const github = githubAppStub()
  let githubAccount = 9_500_000
  const steps = await import('../workflows/coordinator/steps')
  const { botRuntimeProvisioner } = await import('../lib/computer/auto-runtime')
  const { ensureBotRuntime } = await import('../lib/computer/bot-runtime')
  const { db, pool: appPool } = await import('../lib/db')
  const observe = <T extends PgPool | PoolClient>(client: T, statement: (text: string) => void | Promise<void>) => new Proxy(client, {
    get(target, key) {
      if (key === 'query') return (...args: unknown[]) => {
        const first = args[0] as { text?: string } | string
        const before = statement(typeof first === 'string' ? first : first.text ?? '')
        const execute = () => Reflect.apply(target.query, target, args)
        return before ? before.then(execute) : execute()
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const observedPool = (statement: Parameters<typeof observe>[1]) => ({
    query: appPool.query.bind(appPool), connect: async () => observe(await appPool.connect(), statement),
  }) as unknown as PgPool
  const { workspacePool } = await import('../lib/workspace-db')
  const { withFactoryBackgroundWorkspace } = await import('../lib/factory/background-workspace')
  const { withProjectResourceLease } = await import('../lib/project-resources/store')
  const users: string[] = []
  const realProvision = botRuntimeProvisioner.provision
  let provisioned = 0
  // What waking the bot's computer leaves behind: a running cloud machine with its
  // worker device and the bot's desktop. The real ensureBotRuntime records the runtime.
  botRuntimeProvisioner.provision = async (appDb: PgPool, actor: { userId: string; workspaceId: string }, botId: string) => {
    provisioned++
    const deviceId = randomUUID(), sandboxId = `sbx-${randomUUID()}`
    await appDb.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses,"lastSeenAt","sessionOpenedAt") VALUES ($1,$2,'Cloud computer','cloud',true,$3,now(),now())`, [deviceId, actor.userId, JSON.stringify(harnesses)])
    await appDb.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId","sandboxId","deviceId",state,"runtimeReady") VALUES ($1,$2,$3,$4,$5,'running',true)`, [actor.workspaceId, actor.userId, randomUUID(), sandboxId, deviceId])
    await appDb.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [botId, actor.workspaceId, actor.userId])
    const sandbox = { sandboxId, commands: { run: async () => ({ stdout: '', stderr: '', exitCode: 0 }) } }
    await ensureBotRuntime(appDb, actor, botId, sandbox as never, deviceId)
  }
  t.after(async () => {
    await coordinator.flush()
    github.restore()
    botRuntimeProvisioner.provision = realProvision
    threadMachines.restore()
    delete process.env.MIKKA_CLOUD_COMPUTER_TASKS
    await pool.query('DELETE FROM model_order_entries WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_order_settings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM factory_tasks WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM coordinator_events WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM coordinator_bots WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM computer_run_bindings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM thread_machines WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM run_publications WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_connections WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM bot_desktops WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM cloud_machines WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM device_repos WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM repository_settings WHERE "userId" = ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const order = await import('../lib/model-order')
  // Canonical identity freezes at INSERT. Chosen fixture numbers must be
  // present then; changing document metadata later cannot rename a Task.
  const numberedTask = async (userId: string, workspaceId: string, number: number) => {
    const issueId = randomUUID()
    await pool.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",scope,"linearSyncPolicy","linearSyncBlocked",title,content,status,priority)
      VALUES($1,$2,$3,'bound','personal','disabled',true,'Task',$4,'todo','normal')`,
    [issueId, userId, workspaceId, JSON.stringify({ type: 'doc', attrs: { mikka: { number } }, content: [] })])
    return issueId
  }
  // A new workspace: the person's own E2B key and a connected Codex subscription whose account lists gpt-5,
  // 优先使用的模型 left as filled by default (that model) and 运行位置 云端; no cloud runtime.
  const person = async (label: string, e2bKey = true, taskNumber = 7) => {
    const id = await seedUser(pool, label)
    users.push(id)
    // Connected in 插件 › GitHub, with the App on octo/repo: dispatch checks the live list.
    await connectGitHub(github, id, String(++githubAccount), ['octo/repo'])
    // Push is what the GitHub App grants (lib/github/push-grant.ts); record that grant as a live check would.
    await recordPushGrant(pool, id, normalizeRepository('octo/repo').key)
    const ws = { id: await seedPersonalWorkspace(pool, id) }
    const issueId = await numberedTask(id, ws.id, taskNumber)
    const botId = await seedBoundBot(pool, ws.id, id)
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog") VALUES ($1,$2,$3,'codex','connected',1,$5,$4,'synthetic-subject',$6)`, [connection, id, ws.id, 'a'.repeat(64), `synthetic-${connection}`, JSON.stringify({ revision: '1', models: ['gpt-5'] })])
    await pool.query('UPDATE byos_connections SET quota=$2::jsonb WHERE id=$1', [connection, JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), id, ws.id, connection])
    if (e2bKey) await pool.query(`INSERT INTO workspace_e2b_keys ("workspaceId",ciphertext,iv,"keyVersion",last4,"createdBy","updatedBy") VALUES ($1,'x','x',1,'abcd',$2,$2)`, [ws.id, id])
    await order.changeOrder(pool, { ownerId: id, workspaceId: ws.id }, { kind: 'location', location: 'cloud' })
    return { id, workspaceId: ws.id, issueId, botId, connection }
  }
  const dispatch = (userId: string, issueId: string, botId: string) => steps.dispatchRun(userId, { model: { harness: 'codex' as const }, issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, botId)
  const count = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rows[0].n as number
  // The fixture has no native process. Record the daemon's terminal exit
  // receipt explicitly; a status-only host transition must not authorize VM reuse.
  const recordNativeExit = async (runId: string) => {
    const result = await pool.query(`UPDATE agent_runs SET report=COALESCE(report,'{}'::jsonb)||$2::jsonb
      WHERE id=$1 AND status IN ('succeeded','failed','stopped','cancelled')`, [runId,
      JSON.stringify({ safePoint: { session: 'exited', checkpoint: 'unavailable', observedAt: new Date().toISOString() } })])
    assert.equal(result.rowCount, 1)
  }
  const machinePlacement = async (runId: string) => (await pool.query(`SELECT repo."remoteUrl",m."sandboxId",m."deviceId"
    FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId"
    JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [runId])).rows[0]
  // Another numbered task of the same person: a task has one thread (lib/thread-dispatch.ts), so reuse is shown on a second task.
  const anotherTask = async (userId: string, number: number) => {
    return numberedTask(userId, await seedPersonalWorkspace(pool, userId), number)
  }

  await t.test('no runtime yet: the run goes to the cloud and the runtime is created; a second dispatch reuses it', async () => {
    const a = await person('auto-runtime')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId]), 0)
    const first = await dispatch(a.id, a.issueId, a.botId) as unknown as { runId: string; status: string; botId: string }
    assert.equal(first.status, 'queued', JSON.stringify(first))
    assert.equal(first.botId, a.botId)
    const runtime = (await pool.query('SELECT "agentId",harness FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId])).rows
    assert.equal(runtime.length, 1, 'the runtime was created with no manual step')
    assert.equal(runtime[0].harness, 'codex')
    const run = (await pool.query(`SELECT r."agentId",r.status,d.kind,b."botId" FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN computer_run_bindings b ON b."runId"=r.id WHERE r.id=$1`, [first.runId])).rows[0]
    assert.deepEqual(run, { agentId: runtime[0].agentId, status: 'queued', kind: 'cloud', botId: a.botId }, 'queued on the bot cloud computer')
    const bound = (await pool.query('SELECT "connectionId"::text AS c,"modelId" FROM byos_bindings WHERE "consumerId"=$1', [runtime[0].agentId])).rows
    assert.deepEqual(bound, [{ c: a.connection, modelId: 'gpt-5' }], 'the entry\'s own Codex subscription and model are bound to the runtime')

    const second = await dispatch(a.id, await anotherTask(a.id, 8), a.botId) as unknown as { runId: string; status: string }
    assert.equal(second.status, 'queued')
    assert.notEqual(second.runId, first.runId)
    assert.equal(provisioned, 1, 'the computer is woken once')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId]), 1, 'no duplicate runtime')
    assert.equal(await count('SELECT count(*)::int AS n FROM byos_bindings WHERE "consumerId"=$1', [runtime[0].agentId]), 1, 'no duplicate binding')
    assert.equal(await count('SELECT count(*)::int AS n FROM cloud_machines WHERE "ownerId"=$1', [a.id]), 1)
  })

  for (const [index, mode] of ['writable', 'readOnly', 'mcp'].entries()) await t.test(`the ${mode} cloud thread composer starts its next task machine and lifecycle on the same repository and model`, async () => {
    const a = await person(`cloud-composer-${mode}`)
    const issueId = await anotherTask(a.id, 34 + index)
    const first = await steps.dispatchRun(a.id, { model: { harness: 'codex' as const }, issueId, repo: 'octo/repo', ...(mode === 'readOnly' ? { readOnly: true } : {}), requestKey: `dispatch:${randomUUID()}` }, undefined, a.botId) as unknown as { runId: string }
    if (mode === 'mcp') {
      await pool.query('UPDATE agent_runs SET "botId"=NULL,source=\'mcp\' WHERE id=$1', [first.runId])
      await pool.query('UPDATE coordinator_events SET "botId"=NULL WHERE id IN (SELECT t."sourceEventId" FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1)', [first.runId])
      await pool.query('UPDATE factory_tasks SET "botId"=NULL WHERE id IN (SELECT "taskId" FROM factory_attempts WHERE "runId"=$1)', [first.runId])
    }
    const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
    const originalPublication = (await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [first.runId])).rows[0]
    if (mode === 'mcp') {
      assert.equal(original.botId, null)
      assert.equal(original.agentDefinition.repositoryAdmission.workspaceId, a.workspaceId, 'an MCP result destination does not remove the Task Workspace')
      assert.ok(originalPublication?.branch, 'the MCP continuation starts with actual publication authority')
    }
    const runtime = (await pool.query('SELECT * FROM bot_cloud_runtimes WHERE "botId"=$1', [a.botId])).rows[0]
    assert.notEqual(original.deviceRepoId, runtime.repoId, 'a task runs on its own machine, not the Bot computer')
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [first.runId])
    await recordNativeExit(first.runId)
    const originalMachine = (await pool.query('SELECT "sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [first.runId])).rows[0]
    const originalTokens = (await pool.query('SELECT id FROM device_tokens WHERE "boundDeviceId"=$1 AND "revokedAt" IS NULL', [originalMachine.deviceId])).rows.map(row => row.id)
    const before = lifecycleStarts
    const { sendThreadMessage } = await import('../lib/thread-continue')
    const next = await sendThreadMessage(a.id, first.runId, 'Continue with the missing edge case.')
    assert.equal(next.continued, true)
    const run = (await pool.query(`SELECT r.*,repo."remoteUrl",m.state AS machine FROM agent_runs r
      JOIN device_repos repo ON repo.id=r."deviceRepoId" JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [next.runId])).rows[0]
    assert.deepEqual([run.status, run.continuesRunId, run.botId, run.remoteUrl, run.machine], ['queued', first.runId, mode === 'mcp' ? null : a.botId, 'https://github.com/octo/repo.git', 'running'])
    assert.deepEqual(run.agentDefinition.subscription, original.agentDefinition.subscription)
    assert.equal(run.agentDefinition.model, original.agentDefinition.model)
    assert.equal(run.agentDefinition.readOnly, original.agentDefinition.readOnly)
    if (mode === 'mcp') {
      assert.equal(run.agentDefinition.repositoryAdmission?.authority, 'owner_credential')
      assert.equal(run.agentDefinition.repositoryAdmission?.workspaceId, run.workspaceId, 'the new unbound Run retains its canonical Workspace receipt')
      assert.deepEqual((await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [next.runId])).rows[0], originalPublication,
        'a new worker preserves the published Task identifier and branch')
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])).rows[0].agentDefinition, original.agentDefinition,
        'host handoff does not rewrite the original frozen definition')
    }
    assert.match(run.prompt, /Continue with the missing edge case/)
    assert.equal(lifecycleStarts, before + 1)
    assert.deepEqual((await pool.query('SELECT "sandboxId","deviceId" FROM thread_machines WHERE "runId"=$1', [next.runId])).rows[0], originalMachine,
      'an immediate owner continuation reuses the still-running task VM before its idle timer')
    assert.equal(await count('SELECT count(*)::int AS n FROM device_tokens WHERE id=ANY($1::uuid[]) AND "revokedAt" IS NULL', [originalTokens]), 0,
      'the previous worker credential cannot operate after handoff')
  })

  await t.test('the public computer API continues a repository thread on its original repository and starts its task machine', async () => {
    const a = await person('public-composer');
    const issueId = await anotherTask(a.id,39);
    const first = await steps.dispatchRun(a.id,{ model: { harness: 'codex' as const },issueId,repo:'octo/repo',readOnly:true,requestKey:`dispatch:${randomUUID()}`},undefined,a.botId) as unknown as {runId:string};
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`,[first.runId]);
    await recordNativeExit(first.runId);
    const {POST} = await import('../app/api/bots/[botId]/computer/runs/route');
    httpOwner = a.id;
    try {
      const response = await POST(new Request(`https://mikka.example/mikka/api/bots/${a.botId}/computer/runs`,{method:'POST',headers:{origin:'https://mikka.example','content-type':'application/json'},body:JSON.stringify({issueId,harness:'codex',note:'Check the next edge case.'})}),{params:Promise.resolve({botId:a.botId})});
      const result = await response.json();assert.equal(response.status,202,JSON.stringify(result));
      const {rows:[run]} = await pool.query(`SELECT r."continuesRunId",r."agentDefinition",repo."remoteUrl",m.state FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`,[result.runId]);
      assert.equal(run.continuesRunId,first.runId);assert.equal(run.remoteUrl,'https://github.com/octo/repo.git');assert.equal(run.agentDefinition.readOnly,true);assert.equal(run.state,'running');
    } finally { httpOwner=null; }
  });

  await t.test('the public computer API names an Agent with no usable model as agentNoModel, linking to 模型与订阅', async () => {
    // Only a Codex subscription is connected: Claude Code has nothing in 优先使用的模型 and no subscription or key.
    const a = await person('agent-no-model');
    const before = provisioned;
    const {POST} = await import('../app/api/bots/[botId]/computer/runs/route');
    httpOwner = a.id;
    try {
      const response = await POST(new Request(`https://mikka.example/mikka/api/bots/${a.botId}/computer/runs`,{method:'POST',headers:{origin:'https://mikka.example','content-type':'application/json'},body:JSON.stringify({issueId:a.issueId,harness:'claude_code'})}),{params:Promise.resolve({botId:a.botId})});
      assert.equal(response.status,409);
      assert.deepEqual(await response.json(),{error:'agentNoModel',message:'agentNoModel',href:'/settings?section=models'});
    } finally { httpOwner=null; }
    assert.equal(provisioned,before,'no cloud computer is woken for an Agent with no model');
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1',[a.id]),0);
  });

  await t.test('ordinary tasks use existing metadata without waking a sleeping or disconnected parent', async () => {
    const a = await person('sleeping-runtime')
    await dispatch(a.id, a.issueId, a.botId)
    const { ensureBotCloudRuntime } = await import('../lib/computer/auto-runtime')
    const parent = (await pool.query('SELECT "deviceId" FROM cloud_machines WHERE "ownerId"=$1 AND "workspaceId"=$2', [a.id, a.workspaceId])).rows[0]
    const wake = { provision: async () => assert.fail('an existing parent must not be woken') }
    const beforeProvisioned = provisioned
    for (const [index, state] of ['sleeping', 'running'].entries()) {
      await pool.query('UPDATE cloud_machines SET state=$2 WHERE "ownerId"=$1', [a.id, state])
      await pool.query(`UPDATE devices SET "lastSeenAt"=now()-interval '2 minutes',"sessionClosedAt"=clock_timestamp() WHERE id=$1`, [parent.deviceId])
      const parentState = async () => (await pool.query(`SELECT row_to_json(m) AS machine,row_to_json(d) AS device FROM cloud_machines m JOIN devices d ON d.id=m."deviceId" WHERE m."ownerId"=$1 AND m."workspaceId"=$2`, [a.id, a.workspaceId])).rows[0]
      const before = await parentState()
      assert.ok(await ensureBotCloudRuntime(pool, { userId: a.id, workspaceId: a.workspaceId }, a.botId, { harness: 'codex' }, wake))
      const result = await dispatch(a.id, await anotherTask(a.id, 80 + index), a.botId) as unknown as { status: string }
      assert.equal(result.status, 'queued')
      assert.deepEqual(await parentState(), before, 'ordinary dispatch leaves the parent machine and device unchanged')
      assert.equal(provisioned, beforeProvisioned)
    }
    await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "ownerId"=$1`, [a.id])
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [parent.deviceId])
    assert.equal(await ensureBotCloudRuntime(pool, { userId: a.id, workspaceId: a.workspaceId }, a.botId, { harness: 'codex' }, wake), null, 'invalid metadata refuses without waking the parent')
  })

  await t.test('concurrent dispatches of one task create only one thread', async () => {
    const a = await person('concurrent-runtime')
    const results = await Promise.all([dispatch(a.id, a.issueId, a.botId), dispatch(a.id, a.issueId, a.botId)]) as unknown as { runId: string; thread: string }[]
    assert.deepEqual(results.map(result => result.thread).sort(), ['message', 'new'])
    assert.equal(results[0].runId, results[1].runId)
    assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1', [a.issueId]), 1)
  })

  await t.test('a cloud run gets its task branch like a local run, with no grant; a read-only run gets none', async () => {
    const g = await person('cloud-grant')
    // No push grant is recorded or read (decision 2026-11-02-1600).
    await pool.query('DELETE FROM github_repository_installations WHERE "userId"=$1', [g.id])
    const queued = await dispatch(g.id, g.issueId, g.botId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued', JSON.stringify(queued))
    const admitted = (await pool.query(`SELECT r."agentDefinition",p.branch FROM agent_runs r JOIN devices d ON d.id=r."deviceId" AND d.kind='cloud'
      LEFT JOIN run_publications p ON p."runId"=r.id WHERE r.id=$1`, [queued.runId])).rows[0]
    assert.equal(admitted.agentDefinition.repositoryAdmission.authority, 'owner_credential')
    assert.equal(admitted.agentDefinition.repositoryAdmission.targetBranch, admitted.branch)
    await pool.query('UPDATE agent_runs SET status=\'succeeded\',"finishedAt"=now() WHERE id=$1', [queued.runId])

    const readOnly = await steps.dispatchRun(g.id, { model: { harness: 'codex' as const }, issueId: await anotherTask(g.id, 9), repo: 'octo/repo', readOnly: true, requestKey: `dispatch:${randomUUID()}` }, undefined, g.botId) as unknown as { runId: string; status: string }
    assert.equal(readOnly.status, 'queued')
    const definition = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [readOnly.runId])).rows[0].agentDefinition
    assert.equal(definition.readOnly, true)
    assert.equal(definition.repositoryAdmission, undefined)
    assert.equal(await count('SELECT count(*)::int AS n FROM pending_actions WHERE "userId"=$1', [g.id]), 0, 'no approval card')
  })

  await t.test('read-only sticks when a cloud thread continues: a read-only ask on a writable thread, and a read-only thread asked again', async () => {
    const r = await person('cloud-readonly-thread')
    const definitionOf = async (runId: string) => (await pool.query(`SELECT r."agentDefinition",r.thread_id,d.kind,(SELECT count(*)::int FROM run_publications p WHERE p."runId"=r.id) AS publications
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" WHERE r.id=$1`, [runId])).rows[0]
    type Continued = { runId: string; thread: string; threadId: string }
    // Its own task numbers: another person's task 7 on octo/repo already holds that publication branch.
    const work = await anotherTask(r.id, 31)
    const writable = await dispatch(r.id, work, r.botId) as unknown as Continued
    assert.equal((await definitionOf(writable.runId)).agentDefinition.repositoryAdmission?.authority, 'owner_credential', 'the thread starts writable')
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [writable.runId])
    await recordNativeExit(writable.runId)
    const look = await steps.dispatchRun(r.id, { model: { harness: 'codex' as const }, issueId: work, repo: 'octo/repo', readOnly: true, requestKey: `dispatch:${randomUUID()}` }, undefined, r.botId) as unknown as Continued
    assert.deepEqual([look.thread, look.threadId], ['continued', (await definitionOf(writable.runId)).thread_id])
    const looked = await definitionOf(look.runId)
    assert.deepEqual([looked.kind, looked.agentDefinition.readOnly, looked.agentDefinition.repositoryAdmission, looked.publications], ['cloud', true, undefined, 0])
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [look.runId])
    await recordNativeExit(look.runId)
    const again = await dispatch(r.id, work, r.botId) as unknown as Continued
    assert.deepEqual([again.thread, again.threadId], ['continued', (await definitionOf(writable.runId)).thread_id])
    const kept = await definitionOf(again.runId)
    assert.deepEqual([kept.kind, kept.agentDefinition.readOnly, kept.agentDefinition.repositoryAdmission, kept.publications], ['cloud', true, undefined, 0], 'a read-only thread stays read-only')

    // dispatch_bot_computer: a read-only first run, and its continuation, stay read-only.
    const task = await anotherTask(r.id, 32)
    const first = await steps.dispatchComputerThread(r.id, { botId: r.botId, issueId: task, harness: 'codex', readOnly: true }, `call-${randomUUID()}`, undefined, undefined, r.botId) as unknown as Continued
    assert.equal(first.thread, 'new', JSON.stringify(first))
    assert.deepEqual([(await definitionOf(first.runId)).agentDefinition.readOnly, (await definitionOf(first.runId)).agentDefinition.repositoryAdmission], [true, undefined])
    await pool.query('UPDATE agent_runs SET status=\'failed\',"finishedAt"=now() WHERE id=$1', [first.runId])
    await recordNativeExit(first.runId)
    const next = await steps.dispatchComputerThread(r.id, { botId: r.botId, issueId: task, harness: 'codex', note: 'Look further.' }, `call-${randomUUID()}`, undefined, undefined, r.botId) as unknown as Continued
    assert.deepEqual([next.thread, next.threadId], ['continued', (await definitionOf(first.runId)).thread_id])
    assert.deepEqual([(await definitionOf(next.runId)).agentDefinition.readOnly, (await definitionOf(next.runId)).agentDefinition.repositoryAdmission], [true, undefined])
  })

  await t.test('a cloud thread that stopped to ask continues on its own model and subscription; with none it says so and queues nothing', async () => {
    // Production (Acme): the first run ran on its subscription's model, the continuations were frozen with model null
    // and the hosted runner refused each one (subscription_hosted_runtime_unavailable).
    const m = await person('cloud-thread-model')
    type Result = { runId?: string; thread?: string; threadId?: string; error?: string; threadRunId?: string }
    const frozen = async (runId: string) => (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition
    const work = await anotherTask(m.id, 41)
    const first = await dispatch(m.id, work, m.botId) as unknown as Result
    const firstDefinition = await frozen(first.runId!)
    const originalThread = (await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [first.runId])).rows[0].thread_id
    assert.ok(originalThread)
    assert.equal(firstDefinition.model, 'gpt-5')
    // The thread stops to ask the person; the Coordinator continues it.
    await pool.query('UPDATE agent_runs SET status=\'stopped\',"finishedAt"=now() WHERE id=$1', [first.runId])
    await recordNativeExit(first.runId!)
    const next = await steps.dispatchRun(m.id, { model: { harness: 'codex' as const }, issueId: work, note: 'The person answered: use the mobile layout.', requestKey: `dispatch:${randomUUID()}` }, undefined, m.botId) as unknown as Result
    assert.deepEqual([next.thread, next.threadId], ['continued', originalThread], JSON.stringify(next))
    const nextDefinition = await frozen(next.runId!)
    assert.equal(nextDefinition.model, 'gpt-5', 'the continuation keeps the thread\'s model')
    assert.equal(nextDefinition.cliModelSelection, 'explicit')
    assert.equal(nextDefinition.subscription.bindingId, firstDefinition.subscription.bindingId, 'and its subscription')
    assert.equal(nextDefinition.subscription.modelId, nextDefinition.model, 'the hosted runner starts it: its model is the subscription context\'s')

    // A thread whose runs were all frozen without a model (before the fix): told, not filled in, nothing queued.
    await pool.query('UPDATE agent_runs SET status=\'succeeded\',"finishedAt"=now(),"agentDefinition"="agentDefinition"-\'model\' WHERE "issueId"=$1 AND "userId"=$2', [work, m.id])
    await recordNativeExit(next.runId!)
    const runs = async () => Number((await pool.query('SELECT count(*) FROM agent_runs WHERE "userId"=$1', [m.id])).rows[0].count)
    const before = await runs()
    const refused = await steps.dispatchRun(m.id, { model: { harness: 'codex' as const }, issueId: work, note: 'Continue.', requestKey: `dispatch:${randomUUID()}` }, undefined, m.botId) as unknown as Result
    assert.equal(refused.error, 'threadModelUnavailable', JSON.stringify(refused))
    assert.equal(refused.threadRunId, next.runId)
    assert.equal(await runs(), before, 'no run is queued with another model')
    // The person names the model again: the thread continues on it.
    const named = await steps.dispatchRun(m.id, { issueId: work, note: 'Continue.', model: { harness: 'codex', model: 'gpt-5' }, requestKey: `dispatch:${randomUUID()}` }, undefined, m.botId) as unknown as Result
    assert.equal(named.thread, 'continued', JSON.stringify(named))
    assert.equal((await frozen(named.runId!)).model, 'gpt-5')
  })
  for (const entryPoint of ['coordinator', 'desktop'] as const) await t.test(`a default thread may explicitly select another authorized model through ${entryPoint} without claiming the old native Profile origin`, async () => {
    const who = await person(`default-explicit-model-${entryPoint}`, true, entryPoint === 'coordinator' ? 801 : 802)
    const { templateModelsFixture } = await import('./support/template-models')
    const models = templateModelsFixture(['gpt-5', 'gpt-5-next'])
    try {
      await pool.query('UPDATE byos_connections SET "modelCatalog"=$2::jsonb WHERE id=$1', [who.connection, JSON.stringify({ revision: '2', models: ['gpt-5', 'gpt-5-next'] })])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5-next')`, [randomUUID(), who.id, who.workspaceId, who.connection])
      await order.changeOrder(pool, { ownerId: who.id, workspaceId: who.workspaceId }, { kind: 'add', entries: [{ harness: 'codex', model: 'gpt-5-next', source: { kind: 'subscription', connectionId: who.connection } }] })
      const first = await dispatch(who.id, who.issueId, who.botId) as { runId: string }
      const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [first.runId])).rows[0]
      const originalMachine = await machinePlacement(first.runId)
      assert.equal(originalMachine.remoteUrl, 'https://github.com/octo/repo.git')
      assert.equal(original.agentDefinition.agentProfile.source, 'default')
      assert.equal(original.agentDefinition.model, 'gpt-5')
      await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now(),"sessionId"='native-default-original' WHERE id=$1`, [first.runId])
      await recordNativeExit(first.runId)
      const next = await (entryPoint === 'coordinator'
        ? steps.dispatchRun(who.id, { issueId: who.issueId, model: { harness: 'codex', model: 'gpt-5-next' }, note: 'Continue with the explicitly chosen model.', requestKey: `default-model:${randomUUID()}` }, undefined, who.botId)
        : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, harness: 'codex', model: 'gpt-5-next', note: 'Continue with the explicitly chosen model.' }, `default-model:${randomUUID()}`, undefined, undefined, who.botId)) as unknown as { runId?: string; thread?: string; error?: string }
      assert.ok(next.runId, JSON.stringify(next)); assert.equal(next.thread, 'continued')
      assert.deepEqual(await machinePlacement(next.runId), originalMachine, 'changing the selected model keeps this task\'s repository and VM')
      const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [next.runId])).rows[0]
      assert.equal(run.agentDefinition.model, 'gpt-5-next')
      assert.equal(run.agentDefinition.agentProfile.source, 'default')
      assert.equal(run.agentDefinition.agentProfile.targetEntry.model, 'gpt-5-next')
      assert.deepEqual(run.agentDefinition.agentProfile.targetEntry, run.agentDefinition.modelDispatch.entry)
      assert.equal(run.agentDefinition.profileOriginRunId, undefined, 'a new model does not obtain the old native session exemption')
      assert.equal(run.sessionId, null)
      await (await import('../lib/factory/profile-admission')).assertRunProfileClaim(pool, run.id)
    } finally { models.restore() }
  })

  for (const [index, entryPoint, askedModel] of [[0, 'coordinator', 'gpt-5'], [1, 'desktop', 'gpt-5'], [2, 'desktop', 'gpt-5-next']] as const) await t.test(`a historical thread ${entryPoint} selection of ${askedModel} preserves native compatibility only for the exact old target`, async () => {
    const who = await person(`legacy-model-${entryPoint}-${index}`, true, 901 + index)
    const { templateModelsFixture } = await import('./support/template-models')
    const models = templateModelsFixture(['gpt-5', 'gpt-5-next'])
    try {
      await pool.query('UPDATE byos_connections SET "modelCatalog"=$2::jsonb WHERE id=$1', [who.connection, JSON.stringify({ revision: '2', models: ['gpt-5', 'gpt-5-next'] })])
      await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5-next')`, [randomUUID(), who.id, who.workspaceId, who.connection])
      await order.changeOrder(pool, { ownerId: who.id, workspaceId: who.workspaceId }, { kind: 'add', entries: [{ harness: 'codex', model: 'gpt-5-next', source: { kind: 'subscription', connectionId: who.connection } }] })
      const first = await dispatch(who.id, who.issueId, who.botId) as { runId: string }
      const originalMachine = await machinePlacement(first.runId)
      assert.equal(originalMachine.remoteUrl, 'https://github.com/octo/repo.git')
      const legacy = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])).rows[0].agentDefinition
      delete legacy.agentProfile; delete legacy.profileOriginRunId
      legacy.definitionDigest = (await import('../lib/agent-kit/worker-digest')).workerDefinitionDigest(legacy)
      await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now(),"sessionId"='pre-profile-native-session',"agentDefinition"=$2 WHERE id=$1`, [first.runId, JSON.stringify(legacy)])
      await recordNativeExit(first.runId)
      const next = await (entryPoint === 'coordinator'
        ? steps.dispatchRun(who.id, { issueId: who.issueId, model: { harness: 'codex', model: askedModel }, note: 'Continue with the named model.', requestKey: `legacy:${randomUUID()}` }, undefined, who.botId)
        : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, harness: 'codex', model: askedModel, note: 'Continue with the named model.' }, `legacy:${randomUUID()}`, undefined, undefined, who.botId)) as unknown as { runId?: string; error?: string }
      assert.ok(next.runId, JSON.stringify(next))
      assert.deepEqual(await machinePlacement(next.runId), originalMachine, 'either continuation entry preserves the historical thread\'s repository and VM')
      const run = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [next.runId])).rows[0]
      assert.equal(run.agentDefinition.model, askedModel)
      const same = askedModel === legacy.model
      assert.equal((await import('../lib/factory/profile-native-session')).profileNativeSessionMatches(legacy, run.agentDefinition), same)
      if (same) {
        assert.equal(run.agentDefinition.agentProfile, undefined, 'exact historical continuation retains absent metadata')
        assert.equal(run.agentDefinition.subscription.bindingId, legacy.subscription.bindingId)
      } else assert.equal(run.agentDefinition.agentProfile?.source, 'default', 'a new target gets its own current default receipt')
      assert.equal(run.agentDefinition.profileOriginRunId, undefined)
    } finally { models.restore() }
  })

  await t.test('no E2B key of their own: no cloud runtime; with no computer the card offers one or a key, and 云端 then runs on the person\'s own server', async () => {
    const n = await person('no-key', false)
    const before = provisioned
    const result = await dispatch(n.id, n.issueId, n.botId) as unknown as { error: string; reason: string; card: { title: string; options: { action: string }[] } }
    assert.equal(result.error, 'machineUnavailable')
    assert.deepEqual([result.reason, result.card.title, result.card.options.map(option => option.action)], ['noDevice', '没有能跑这个任务的模型', ['connectServer', 'e2bKey', 'modelSettings']])
    assert.equal(provisioned, before, 'no cloud computer is woken without a key')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [n.botId]), 0)
    // 运行位置 云端 (the default) with no key, and their own server online (参与调度 on), its Codex reporting gpt-5: it takes the run.
    const server = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt") VALUES ($1,$2,'Server','local','server',true,now(),$3,now())`, [server, n.id, JSON.stringify([{ harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }])])
    await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`, [randomUUID(), n.id, server, `codex-${server.slice(0, 8)}`])
    const queued = await dispatch(n.id, n.issueId, n.botId) as unknown as { runId: string; status: string }
    assert.equal(queued.status, 'queued')
    assert.equal((await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1', [queued.runId])).rows[0].deviceId, server)
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [n.botId]), 0)
  })

  await t.test('a repository dispatch can select Cloudflare without an E2B key and preserves the billing refusal', async t => {
    const fixture = await person('cloudflare-without-e2b', false)
    const keys = ['NODE_ENV', 'MIKKA_FLAG_OVERRIDES', 'MIKKA_TASK_MACHINE_BRIDGE_TOKEN'] as const
    const previous = keys.map(key => process.env[key])
    t.after(() => keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else Object.assign(process.env, { [key]: value })
    }))
    Object.assign(process.env, { NODE_ENV: 'test', MIKKA_TASK_MACHINE_BRIDGE_TOKEN: 'synthetic-coordinator-fixture',
      MIKKA_FLAG_OVERRIDES: JSON.stringify({ 'mikka-task-provider': 'cloudflare' }) })
    const result = await dispatch(fixture.id, fixture.issueId, fixture.botId) as { error?: string; failedRunId?: string }
    assert.equal(result.error, 'points_exhausted', JSON.stringify(result))
    assert.ok(result.failedRunId)
    const { rows: [run] } = await pool.query(`SELECT status,error,"agentDefinition"->'taskCompute'->>'provider' AS provider
      FROM agent_runs WHERE id=$1 AND "userId"=$2`, [result.failedRunId, fixture.id])
    assert.deepEqual(run, { status: 'failed', error: 'points_exhausted', provider: 'cloudflare' })
  })

  await t.test('legacy Cloudflare billing refusal honors an admitted local recovery grant', async t => {
    const keys = ['MIKKA_FLAG_OVERRIDES', 'MIKKA_CLOUDFLARE_TASK_WORKSPACES', 'MIKKA_TASK_MACHINE_BRIDGE_TOKEN'] as const
    const previous = keys.map(key => process.env[key])
    t.after(() => keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else Object.assign(process.env, { [key]: value })
    }))
    delete process.env.MIKKA_FLAG_OVERRIDES
    process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = 'synthetic-legacy-coordinator-fixture'
    for (const withServer of [false, true]) {
      const fixture = await person('legacy-cloudflare-billing', withServer, withServer ? 33295 : 33294)
      const event = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
        VALUES ($1,$2,$3,$4,'user_message',$1::uuid::text,'{"text":"Run this repository task."}',now())`,
      [event, fixture.id, fixture.botId, fixture.issueId])
      const server = randomUUID()
      let previousRunId: string | undefined
      if (withServer) {
        delete process.env.MIKKA_CLOUDFLARE_TASK_WORKSPACES
        const previous = await steps.dispatchRun(fixture.id, { model: { harness: 'codex', model: 'gpt-5' }, issueId: fixture.issueId,
          repo: 'octo/repo', sourceEventId: event, readOnly: true }, undefined, fixture.botId) as { runId?: string }
        assert.ok(previous.runId, JSON.stringify(previous))
        previousRunId = previous.runId
        await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [previousRunId])
        await pool.query('DELETE FROM thread_machines WHERE "runId"=$1', [previousRunId])
        await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
          VALUES ($1,$2,'Server','local','server',true,now(),$3,now())`, [server, fixture.id, JSON.stringify([
          { harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] },
        ])])
        await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex',$4)`,
          [randomUUID(), fixture.id, server, `codex-${server.slice(0, 8)}`])
      }
      process.env.MIKKA_CLOUDFLARE_TASK_WORKSPACES = fixture.workspaceId
      const result = await steps.dispatchRun(fixture.id, { model: { harness: 'codex' }, issueId: fixture.issueId,
        repo: 'octo/repo', sourceEventId: event }, undefined, fixture.botId) as { error?: string; failedRunId?: string; runId?: string; fallback?: string }
      const { rows: [failed] } = await pool.query(`SELECT id,error,"agentDefinition"->>'allowLocalRecovery' AS eligible
        FROM agent_runs WHERE "userId"=$1 AND status='failed' AND id IS DISTINCT FROM $2::uuid`, [fixture.id, previousRunId ?? null])
      assert.equal(failed?.eligible, 'true', JSON.stringify(result))
      assert.equal(failed?.error, 'points_exhausted')
      if (withServer) {
        assert.equal(result.fallback, 'cloudUnavailable', JSON.stringify(result))
        const { rows: [local] } = await pool.query(`SELECT "deviceId", "agentDefinition"->>'model' AS model, "agentDefinition"->>'readOnly' AS "readOnly" FROM agent_runs WHERE id=$1`, [result.runId])
        assert.deepEqual(local, { deviceId: server, model: 'gpt-5', readOnly: 'true' })
      } else {
        assert.equal(result.error, 'points_exhausted', JSON.stringify(result))
        assert.equal(result.failedRunId, failed.id)
      }
    }
  })

  await t.test('default dispatch reuses the first active Bot and only its runtime, regardless of names', async () => {
    const c = await person('coordinator')
    // The person already has a bot named Coordinator: it keeps its name and stays theirs.
    const theirs = randomUUID()
    await pool.query(`INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,'Coordinator')`, [theirs, c.workspaceId, c.id])
    const before = provisioned
    const { coordinatorBot } = await import('../lib/coordinator/coordinator-bot')
    // Dispatched from the web in c's workspace: that workspace's Coordinator.
    const coordinator = (await coordinatorBot(c.id, c.workspaceId)).botId
    const dispatchAsCoordinator = (issueId = c.issueId) => steps.dispatchRun(c.id, { model: { harness: 'codex' as const }, issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, coordinator)
    const first = await dispatchAsCoordinator() as unknown as { runId: string; status: string }
    assert.equal(first.status, 'queued', JSON.stringify(first))
    assert.equal(coordinator, c.botId, 'a later Bot named Coordinator cannot change the default')
    const run = (await pool.query(`SELECT r."botId" AS "runBotId",b."botId" FROM agent_runs r JOIN computer_run_bindings b ON b."runId"=r.id WHERE r.id=$1`, [first.runId])).rows[0]
    assert.deepEqual(run, { runBotId: coordinator, botId: coordinator })
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [theirs]), 0, 'the other Bot never lends its runtime')
    const second = await dispatchAsCoordinator(await anotherTask(c.id, 8)) as unknown as { status: string }
    assert.equal(second.status, 'queued')
    assert.equal(provisioned, before + 1, 'woken once')
    assert.equal(await count('SELECT count(*)::int AS n FROM bots WHERE "ownerId"=$1 AND "workspaceId"=$2',[c.id,c.workspaceId]), 2, 'no hidden Bot was created')
    assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [coordinator]), 1, 'no duplicate runtime')
    // An ordinary bot row: it is listed with the workspace's bots.
    const { workspaceBots } = await import('../lib/workspace-admin/bots')
    assert.ok((await workspaceBots(c.workspaceId)).some(bot => bot.id === coordinator))
    const { agentRuns, agents } = await import('../lib/db/schema')
    const { runBotId } = await import('../lib/run-bot-name')
    const { db } = await import('../lib/db')
    const { eq } = await import('drizzle-orm')
    const [row] = await db.select({ botId: runBotId }).from(agentRuns).innerJoin(agents, eq(agents.id, agentRuns.agentId)).where(eq(agentRuns.id, first.runId))
    assert.equal(row.botId, coordinator, 'the thread belongs to the Coordinator bot row, which the left column opens as the Coordinator chat')
  })

  await t.test('MIKKA_CLOUD_COMPUTER_TASKS=0: no runtime is created and the bot shows the card', async () => {
    const b = await person('kill-switch')
    process.env.MIKKA_CLOUD_COMPUTER_TASKS = '0'
    try {
      const before = provisioned
      const result = await dispatch(b.id, b.issueId, b.botId) as unknown as { error: string; reason: string; card: { title: string } }
      assert.equal(result.error, 'machineUnavailable')
      assert.deepEqual([result.reason, result.card.title], ['cloudTemporarilyUnavailable', '没有能跑这个任务的模型'])
      assert.equal(provisioned, before)
      assert.equal(await count('SELECT count(*)::int AS n FROM bot_cloud_runtimes WHERE "botId"=$1', [b.botId]), 0)
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [b.id]), 0)
    } finally { delete process.env.MIKKA_CLOUD_COMPUTER_TASKS }
  })

  await t.test('a cloud startup refusal with an existing E2B key does not say the key is missing', async () => {
    const a = await person('cloud-start-refused')
    const provision = botRuntimeProvisioner.provision
    botRuntimeProvisioner.provision = async () => { throw new Error('synthetic capacity refusal') }
    try {
      const result = await dispatch(a.id, a.issueId, a.botId) as unknown as { error: string; reason: string; card: { description: string; options: { action: string }[] } }
      assert.equal(result.reason, 'cloudTemporarilyUnavailable')
      assert.equal(result.card.description, '云端暂时无法启动')
      assert.deepEqual(result.card.options.map(option => option.action), ['modelSettings'], 'do not ask to fill a key that is already present')
      assert.equal(await count('SELECT count(*)::int AS n FROM agent_runs WHERE "userId"=$1', [a.id]), 0, 'a failed startup leaves no queued run')
    } finally { botRuntimeProvisioner.provision = provision }
  })

  // The 电脑 policy governs computer use only: a repository task (octo/repo has a remote) runs on a task machine without a desktop.
  await t.test('a workspace whose 电脑 policy is deny still runs a repository task in the cloud', async () => {
    const c = await person('policy-deny')
    await pool.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1) ON CONFLICT ("workspaceId") DO UPDATE SET permission='deny'`, [c.workspaceId])
    const result = await dispatch(c.id, c.issueId, c.botId) as unknown as { runId: string; status: string; botId: string }
    assert.equal(result.status, 'queued', JSON.stringify(result))
    assert.equal(result.botId, c.botId)
    const run = (await pool.query(`SELECT r.status,d.kind,repo."remoteUrl" FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [result.runId])).rows[0]
    assert.equal(run.status, 'queued')
    assert.equal(run.kind, 'cloud')
    assert.ok(run.remoteUrl, 'the queued run is a repository task')
  })
  for (const parentState of ['running', 'sleeping']) await t.test(`ordinary queues and Factory checks share owned metadata admission with a ${parentState} parent`, async () => {
    const personState = await person('factory-stage-admission')
    await dispatch(personState.id, personState.issueId, personState.botId)
    const issueId = await seedIssue(pool, personState.id)
    const producer = await steps.dispatchComputerThread(personState.id, { botId: personState.botId, issueId, harness: 'codex' }, `admission:${randomUUID()}`) as { runId: string }
    const [{ factoryRuntimeForBot }, { factoryBinding }, { queueCloudRun }, { configureFactoryCheck }] = await Promise.all([
      import('../lib/factory/runtime'), import('../lib/factory/dispatch'), import('../lib/computer/queue-run'), import('../lib/factory/checks'),
    ])
    const runtime = factoryRuntimeForBot(personState.botId)
    const source = (await pool.query(`SELECT r.*,repo."repoPath" FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [producer.runId])).rows[0]
    const parent = (await pool.query('SELECT * FROM bot_cloud_runtimes WHERE "botId"=$1 AND harness=\'codex\'', [personState.botId])).rows[0]
    const task = (await pool.query('SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1', [producer.runId])).rows[0]
    const actor = { userId: personState.id, workspaceId: personState.workspaceId }
    const beforeProviderCalls = provisioned, beforeHandoffs = stageHandoffs.length
    await withProjectResourceLease(personState.id, personState.workspaceId, async () => {
      const client = await appPool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"='producer-session',report=$2,"startedAt"=COALESCE("startedAt",clock_timestamp()-interval '1 second'),"finishedAt"=clock_timestamp() WHERE id=$1`, [producer.runId, JSON.stringify({ sourceCommit:'a'.repeat(40), deliverableCommit:'b'.repeat(40), verify:{status:'not_run'} })])
        await addFactoryVisualEvidence(client, producer.runId)
        const candidate = await runtime.store.apply(personState.id, factoryBinding(task), randomUUID(), { action:'candidate',runId:producer.runId,
          candidate:{kind:'deliverable',sha:null,repository:source.repoPath,environment:`device:${source.deviceId}`,scope:`issue:${issueId}`} }, client)
        const finished = await runtime.store.apply(personState.id, factoryBinding(candidate.task), randomUUID(), { action:'finish',status:'passed',reason:'Synthetic completed delivery',output:{runId:producer.runId},
          evidence:[{artifact:`run-report:${producer.runId}`,kind:'report',runId:producer.runId,sessionId:'producer-session',candidateId:candidate.task.candidateId,sha:null,environment:`device:${source.deviceId}`,recordedAt:new Date().toISOString()}] }, client)
        const pending = await runtime.store.apply(personState.id, factoryBinding(finished.task), randomUUID(), {action:'advance',stage:'review',reason:'Independent inspection'}, client)
        const input = { botId:personState.botId,issueId,agentId:parent.agentId,deviceRepoId:parent.repoId,title:'Inspect delivery',body:'Read the existing result.',
          model:source.agentDefinition.model,subscriptionBindingId:source.agentDefinition.subscription.bindingId,readOnly:true,idempotencyKey:`factory:${pending.task.attemptId}` }
        await client.query(`UPDATE cloud_machines SET state=$3 WHERE "workspaceId"=$1 AND "ownerId"=$2`, [actor.workspaceId, actor.userId, parentState])
        const otherBot = randomUUID(), otherDevice = randomUUID(), unmappedRepo = randomUUID()
        await client.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath") SELECT $1,"deviceId",$2,$3 FROM agents WHERE id=$4`, [unmappedRepo,actor.userId,`/fixture/unmapped/${unmappedRepo}`,parent.agentId])
        await client.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled) VALUES ($1,$2,'Other device','cloud',true)`, [otherDevice,actor.userId])
        await client.query('INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,$4)', [otherBot,actor.workspaceId,actor.userId,'Another Bot'])
        await client.query('INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,2)', [otherBot,actor.workspaceId,actor.userId])
        const before = (await client.query(`SELECT (SELECT count(*) FROM agent_runs WHERE "userId"=$1)::int AS runs,(SELECT count(*) FROM thread_machines WHERE "ownerId"=$1)::int AS machines`, [actor.userId])).rows[0]
        await assert.rejects(queueCloudRun(appPool, {...actor,userId:'foreign-owner'}, input, client), {status:409})
        await assert.rejects(queueCloudRun(appPool, {...actor,workspaceId:randomUUID()}, input, client), {status:409})
        await assert.rejects(queueCloudRun(appPool, actor, {...input,botId:otherBot}, client), {status:409}, 'a different Bot cannot borrow this runtime')
        for (const [label, sql, values] of [
          ['missing Bot runtime', 'DELETE FROM bot_cloud_runtimes WHERE "botId"=$1', [personState.botId]],
          ['unmapped private repository', 'UPDATE bot_cloud_runtimes SET "repoId"=$2 WHERE "botId"=$1', [personState.botId,unmappedRepo]],
          ['disabled device', 'UPDATE devices SET enabled=false WHERE id=(SELECT "deviceId" FROM agents WHERE id=$1)', [parent.agentId]],
          ['different repository device', 'UPDATE device_repos SET "deviceId"=$2 WHERE id=$1', [parent.repoId, otherDevice]],
          ['archived Bot', 'UPDATE bots SET "archivedAt"=now() WHERE id=$1', [personState.botId]],
          ['computer policy', `INSERT INTO workspace_computer_policies ("workspaceId",permission,version) VALUES ($1,'deny',1) ON CONFLICT ("workspaceId") DO UPDATE SET permission='deny'`, [actor.workspaceId]],
        ] as const) {
          await client.query('SAVEPOINT unavailable_target')
          await client.query(sql, [...values])
          await assert.rejects(queueCloudRun(appPool, actor, input, client), {status:409}, label)
          await client.query('ROLLBACK TO SAVEPOINT unavailable_target')
        }
        assert.deepEqual((await client.query(`SELECT (SELECT count(*) FROM agent_runs WHERE "userId"=$1)::int AS runs,(SELECT count(*) FROM thread_machines WHERE "ownerId"=$1)::int AS machines`, [actor.userId])).rows[0], before)
        const parentBefore = (await client.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [actor.workspaceId,actor.userId])).rows[0].value
        const ordinary = await queueCloudRun(appPool, actor, {...input,idempotencyKey:`ordinary:${randomUUID()}`}, client)
        assert.equal((await client.query('SELECT status FROM agent_runs WHERE id=$1',[ordinary.runId])).rows[0].status,'queued')
        const queued = await queueCloudRun(appPool, actor, input, client)
        await client.query('SAVEPOINT mismatched_check')
        await client.query('UPDATE computer_run_bindings SET "botId"=$2 WHERE "runId"=$1', [queued.runId,otherBot])
        await assert.rejects(configureFactoryCheck(client, pending.task, queued.runId), /factoryCheckHarnessUnavailable/, 'Factory checks cannot borrow another Bot runtime')
        await client.query('ROLLBACK TO SAVEPOINT mismatched_check')
        await configureFactoryCheck(client, pending.task, queued.runId)
        const check = (await client.query('SELECT kind,"agentDefinition","sessionId" FROM agent_runs WHERE id=$1',[queued.runId])).rows[0]
        assert.equal(check.kind,'acceptance')
        assert.equal(check.sessionId,null,'the checker receives an independent native session')
        assert.deepEqual(check.agentDefinition.subscription,source.agentDefinition.subscription)
        assert.equal(check.agentDefinition.apiKey,undefined)
        assert.equal(check.agentDefinition.model,source.agentDefinition.model)
        assert.equal(check.agentDefinition.executionIdentity.requester,actor.userId)
        assert.deepEqual((await client.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2',[actor.workspaceId,actor.userId])).rows[0].value,parentBefore)
        assert.equal(provisioned,beforeProviderCalls,'metadata staging cannot wake or replace the parent')
        assert.equal(stageHandoffs.length,beforeHandoffs,'only the existing after-commit callback may start the separate thread')
      } finally { try { await client.query('ROLLBACK') } finally { client.release() } }
    })
  })

  for (const parentState of ['running', 'sleeping'] as const) await t.test(`a no-repository desktop deliverable gets independent checks and human acceptance with its parent ${parentState}`, async () => {
    const personState = await person(`factory-desktop-${parentState}`)
    await dispatch(personState.id, personState.issueId, personState.botId)
    const issueId = await seedIssue(pool, personState.id)
    await pool.query('UPDATE cloud_machines SET state=$3 WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id,parentState])
    const executeParentBefore = (await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value
    const beforeExecuteProvisioned = provisioned
    const result = await steps.dispatchComputerThread(personState.id, { botId: personState.botId, issueId, harness: 'codex' }, `desktop:${randomUUID()}`) as { runId?: string; error?: string }
    assert.ok(result.runId, JSON.stringify(result))
    assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value,executeParentBefore,'execute leaves the parent unchanged')
    assert.equal(provisioned,beforeExecuteProvisioned)
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { factoryCheckAssignment } = await import('../lib/factory/checks')
    const { factoryBinding } = await import('../lib/factory/dispatch')
    const runtime = factoryRuntimeForBot(personState.botId)
    const sha = 'b'.repeat(40)
    const { isCurrentFactoryDeliverable } = await import('../lib/factory/execution-kind')
    assert.equal(await isCurrentFactoryDeliverable(pool, personState.id, result.runId!),true)
    assert.equal(await isCurrentFactoryDeliverable(pool, 'another-owner', result.runId!),false)
    const complete = async (runId: string, check = false) => {
      const assignment = check ? await factoryCheckAssignment(pool as never, personState.id, runId) : null
      if (assignment) { assert.equal(assignment.factoryCheck.reportOnly, true); assert.equal(assignment.baseBranch, sha, 'the checker inspects the actual delivery snapshot, not the original source commit') }
      await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=clock_timestamp()-interval '1 second' WHERE id=$1`, [runId, `desktop-${runId}`])
      if (!check) await addFactoryVisualEvidence(pool, runId)
      const { persistRunCompletion } = await import('../lib/run-publications')
      await persistRunCompletion(personState.id, runId, { stopReason:'submitted', report: {
        sourceCommit: assignment ? assignment.baseBranch : 'a'.repeat(40), ...(!check ? { deliverableCommit: sha } : {}), summary: 'Inspected the desktop delivery and its evidence.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
        criteria: [{ text: 'Requested desktop result exists', passed: true, evidence: 'Inspected the persisted delivery report.' }],
        ...(assignment ? { check: { sha: assignment.baseBranch, readOnly: true } } : {}),
      } })
      assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1',[runId])).rows[0].status,'succeeded','the real server completion path agrees with the daemon for a no-build delivery')
      await runtime.reconcile.run(personState.id, runId)
    }
    const current = async () => (await pool.query(`SELECT t.*,a."runId",c.kind AS "candidateKind",c.sha FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" LEFT JOIN factory_candidates c ON c.id=t."candidateId" WHERE t."issueId"=$1 AND t."userId"=$2 ORDER BY t."createdAt" DESC LIMIT 1`, [issueId, personState.id])).rows[0]
    const { withDeviceDatabaseAuthority, withDeviceUnitFence } = await import('../lib/db/device-scope')
    const { factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
    const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
    const parentProviderCalls = provisioned
    const completeFromDevice = async (sourceRunId: string, check: boolean, unit: boolean, expectsHandoff = true) => {
      if (parentState === 'sleeping') await pool.query(`UPDATE cloud_machines SET state='sleeping' WHERE "workspaceId"=$1 AND "ownerId"=$2`, [personState.workspaceId, personState.id])
      const parentBefore = (await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId,personState.id])).rows[0].value
      const sourceToken = (await pool.query(`SELECT token.id FROM device_tokens token JOIN agent_runs r ON r."deviceId"=token."boundDeviceId" WHERE r.id=$1 AND token."revokedAt" IS NULL`, [sourceRunId])).rows[0]
      assert.ok(sourceToken)
      const realEnqueue = factoryAutomaticRuntime.enqueue, beforeHandoffs = stageHandoffs.length
      factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
      try {
        const fence = unit ? withDeviceUnitFence : withDeviceDatabaseAuthority
        await fence({ tokenId:sourceToken.id, userId:personState.id }, () => complete(sourceRunId,check))
      } finally { factoryAutomaticRuntime.enqueue = realEnqueue }
      assert.equal((await pool.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1',[sourceToken.id])).rows[0].revokedAt,null,'the device request only queues host work; it does not revoke itself')
      if (!expectsHandoff) {
        assert.equal(stageHandoffs.length, beforeHandoffs, 'v2 review enters approval without enqueueing a Verify run')
        assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2', [personState.workspaceId, personState.id])).rows[0].value, parentBefore)
        assert.equal(provisioned, parentProviderCalls, 'finishing review performs no provider I/O inside the device unit fence')
        return
      }
      assert.equal(stageHandoffs.length,beforeHandoffs+1,'production enqueue registers durable host work rather than calling provider I/O in the device request')
      const [actor,previous,runId] = stageHandoffs.at(-1)!
      assert.equal(await handoffFactoryCloudStage(appPool,{...actor,userId:'foreign-owner'},previous,runId),false)
      assert.equal(await handoffFactoryCloudStage(appPool,actor,randomUUID(),runId),false,'a mismatched completed source cannot authorize the handoff')
      assert.equal(await handoffFactoryCloudStage(appPool,actor,previous,runId),true,'the separate host step starts the independent checker after revoking the source worker')
      assert.ok((await pool.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1',[sourceToken.id])).rows[0].revokedAt)
      assert.deepEqual((await pool.query('SELECT row_to_json(m) AS value FROM cloud_machines m WHERE "workspaceId"=$1 AND "ownerId"=$2',[personState.workspaceId,personState.id])).rows[0].value,parentBefore,'the separate stage preserves the original parent machine')
      assert.equal(provisioned,parentProviderCalls)
    }
    await completeFromDevice(result.runId!, false, false)
    const review = await current()
    const reviewDevice = (await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1',[review.runId])).rows[0].deviceId
    assert.equal(reviewDevice,(await pool.query('SELECT "deviceId" FROM thread_machines WHERE "runId"=$1',[review.runId])).rows[0].deviceId)

    assert.equal(review.stage, 'review', JSON.stringify(review))
    assert.equal(review.status, 'running')
    assert.equal(review.candidateKind, 'deliverable')
    assert.equal(review.sha, null, 'no invented Git commit')
    await completeFromDevice(review.runId, true, true, false)
    const pending = await current()
    assert.deepEqual([pending.stage, pending.status], ['approval', 'pending'])
    const checks = (await pool.query(`SELECT stage,count(*)::int AS count FROM factory_attempts WHERE "taskId"=$1 AND stage IN ('review','verify') GROUP BY stage ORDER BY stage`, [pending.id])).rows
    assert.deepEqual(checks, [{ stage: 'review', count: 1 }], 'new v2 deliveries use one independent review and no automatic Verify')
    const sessionId = randomUUID()
    await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), personState.id])
    const { createFactoryMerges } = await import('../lib/factory/merge')
    const noGitHub = async () => { throw new Error('A deliverable must not call GitHub') }
    const { createFactoryHumanStore } = await import('../lib/factory/human-store')
    const { handleFactory, handleFactoryList } = await import('../lib/factory/http')
    const humanStore = createFactoryHumanStore(pool, id => factoryRuntimeForBot(id).store)
    const discovered = await handleFactoryList(humanStore, { userId: personState.id, issueId })
    assert.equal(discovered.status, 200)
    assert.ok((discovered.body as {tasks:{id:string}[]}).tasks.some(task => task.id === pending.id))
    const request = { userId: personState.id, method:'GET', taskId:pending.id, origin:null, url:`http://localhost/api/factory/tasks/${pending.id}` }
    assert.equal((await handleFactory(humanStore, request)).status, 200)
    assert.equal((await handleFactory(humanStore, {...request,userId:'another-owner'})).status, 404)
    assert.equal((await handleFactory(factoryRuntimeForBot(null).store, request)).status, 404, 'runtime scope stays fixed; only human APIs resolve the persisted Bot')
    const merges = createFactoryMerges(pool, async () => true, humanStore, { pullRequest: noGitHub, mergeMethods: noGitHub, merge: noGitHub })
    const accepted = await withFactoryBackgroundWorkspace(pool, personState.id, { kind: 'task', id: pending.id }, () =>
      merges.accept({ userId: personState.id, sessionId }, { binding: factoryBinding(pending), eventId: randomUUID() }, null))
    assert.equal(accepted.status, 'accepted')
    assert.deepEqual([(await current()).stage, (await current()).status], ['approval', 'passed'])
  })

  // These regressions drive the ordinary cloud entry points. The real PG
  // lifecycle is exercised with explicit synthetic native completions; they
  // do not claim that a provider executed a plan or a browser signed in.
  type SpecPerson = Awaited<ReturnType<typeof person>>
  const ownerSpecRequest = async (who: SpecPerson, text = 'Plan this small repository change and wait for human approval.') => {
    const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
    return (await recordPersonalSubmission(db, who.id, text, { botId: who.botId, submissionId: randomUUID() })).eventId
  }
  const specState = async (who: SpecPerson) => {
    const { rows: [task] } = await pool.query(`SELECT t.*,a."runId",a.status AS "attemptStatus" FROM factory_tasks t
      JOIN factory_attempts a ON a.id=t."attemptId" WHERE t."userId"=$1 AND t."issueId"=$2 AND t."botId"=$3 ORDER BY t."createdAt" DESC,t.id DESC LIMIT 1`, [who.id, who.issueId, who.botId])
    const { rows: [counts] } = await pool.query(`SELECT
      (SELECT count(*)::int FROM factory_tasks WHERE "userId"=$1 AND "issueId"=$2) AS tasks,
      (SELECT count(*)::int FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."userId"=$1 AND t."issueId"=$2) AS attempts,
      (SELECT count(*)::int FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."userId"=$1 AND t."issueId"=$2 AND a.stage='execute') AS executions,
      (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1 AND "issueId"=$2) AS runs,
      (SELECT count(*)::int FROM run_publications WHERE "userId"=$1 AND "runId" IN (SELECT id FROM agent_runs WHERE "issueId"=$2)) AS publications,
      (SELECT count(*)::int FROM factory_spec_approvals s JOIN factory_tasks t ON t.id=s."taskId" WHERE t."userId"=$1 AND t."issueId"=$2) AS approvals`, [who.id, who.issueId])
    const run = task?.runId ? (await pool.query(`SELECT r.*,d.kind AS "deviceKind",repo."remoteUrl",m.state AS "machineState"
      FROM agent_runs r JOIN devices d ON d.id=r."deviceId" JOIN device_repos repo ON repo.id=r."deviceRepoId"
      LEFT JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [task.runId])).rows[0] : null
    return { task, counts, run }
  }
  const completeSpec = async (who: SpecPerson, runId: string) => {
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=clock_timestamp()-interval '1 second' WHERE id=$1`, [runId, `isolated-planner-${runId}`])
    await persistRunCompletion(who.id, runId, { stopReason: 'submitted', report: {
      summary: 'APPROVED_SPEC_CONTEXT_1276: use the two-section document plan. Synthetic native specification result in an isolated PG regression.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
    } })
    assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status, 'succeeded')
    await factoryRuntimeForBot(who.botId).reconcile.run(who.id, runId)
    const ready = await specState(who)
    assert.deepEqual([ready.task.stage, ready.task.status, ready.counts.executions, ready.counts.publications, ready.counts.approvals], ['spec', 'passed', 0, 0, 0])
    return ready
  }
  for (const [index, entry] of ['coordinator', 'desktop', 'http', 'superseded', 'delayed', 'expired', 'closed', 'legacy-closed', 'cancel-race', 'not-sent', 'unconfirmed'].entries()) await t.test(`cloud needsSpec: ${entry} admission and approved queue lifecycle`, { timeout: 30_000 }, async t => {
    // The writable executor must receive its own branch; changing document
    // metadata after creation cannot rename the already issued CLOU-7.
    const who = await person(`cloud-spec-${entry}`, true, 1201 + index)
    const { rows: [taskIdentity] } = await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [who.issueId])
    assert.equal(taskIdentity.issuedIdentifier, `CLOU-${1201 + index}`)
    // With custom Profiles present, nothing chooses one: both stages run with none.
    const { AgentProfileStore } = await import('../lib/factory/agent-profile')
    await new AgentProfileStore(pool).create({ ownerId: who.id, workspaceId: who.workspaceId }, { name: 'spec', description: 'An unchosen role', instructions: 'FIXTURE_ROLE_spec', skills: [] })
    try {
      let result: { runId?: string; error?: string }
      let sourceEventId: string | undefined
      if (entry === 'http') {
        const { POST } = await import('../app/api/bots/[botId]/computer/runs/route')
        httpOwner = who.id
        try {
          const response = await POST(new Request(`https://mikka.example/mikka/api/bots/${who.botId}/computer/runs`, {
            method: 'POST', headers: { origin: 'https://mikka.example', 'content-type': 'application/json' },
            body: JSON.stringify({ issueId: who.issueId, needsSpec: true, harness: 'codex', note: 'Plan before implementation; wait for the human spec approval.' }),
          }), { params: Promise.resolve({ botId: who.botId }) })
          result = await response.json(); assert.equal(response.status, 202, JSON.stringify(result))
        } finally { httpOwner = null }
      } else {
        sourceEventId = await ownerSpecRequest(who)
        result = await (entry !== 'desktop'
          ? steps.dispatchRun(who.id, { model: { harness: 'codex' as const }, issueId: who.issueId, repo: 'octo/repo', needsSpec: true, sourceEventId, requestKey: `spec:${randomUUID()}` }, undefined, who.botId)
          : steps.dispatchComputerThread(who.id, { botId: who.botId, issueId: who.issueId, harness: 'codex', needsSpec: true, sourceEventId }, `spec:${randomUUID()}`, undefined, undefined, who.botId)) as typeof result
      }
      assert.ok(result.runId, JSON.stringify(result))
      const planned = await specState(who)
      assert.deepEqual([planned.task.stage, planned.task.status, planned.task.route.flowVersion, planned.task.route.needsSpec], ['spec', 'running', 2, true])
      if (sourceEventId) assert.equal(planned.task.sourceEventId, sourceEventId)
      assert.deepEqual(planned.counts, { tasks: 1, attempts: 1, executions: 0, runs: 1, publications: 0, approvals: 0 })
      assert.deepEqual([planned.run.id, planned.run.kind, planned.run.deviceKind, planned.run.machineState], [result.runId, 'plan', 'cloud', 'running'])
      assert.equal(planned.run.agentDefinition.readOnly, true)
      assert.equal(planned.run.agentDefinition.repositoryAdmission, undefined, 'a spec cannot acquire implementation publication authority')
      assert.equal(planned.run.agentDefinition.agentProfile.profileId, 'default', 'no Profile is chosen automatically')
      assert.doesNotMatch(planned.run.prompt, /FIXTURE_ROLE_/)
      assert.equal(planned.run.agentDefinition.model, 'gpt-5')
      assert.equal(planned.run.agentDefinition.apiKey, undefined)
      assert.equal(planned.run.agentDefinition.subscription.route, 'codex_cli')
      assert.equal(planned.run.agentDefinition.executionIdentity.requester, who.id)
      assert.equal(planned.run.agentDefinition.executionIdentity.billingAccount.model.kind, 'subscription')
      assert.equal(planned.run.agentDefinition.executionIdentity.billingAccount.model.ownerId, who.id)
      if (entry === 'desktop' || entry === 'http') return

      const { rows: [plannerMachine] } = await pool.query(`SELECT m."sandboxId",m."deviceId",m."repoId",token.id AS "tokenId"
        FROM thread_machines m JOIN device_tokens token ON token."boundDeviceId"=m."deviceId" AND token."revokedAt" IS NULL
        WHERE m."runId"=$1`, [result.runId])
      assert.ok(plannerMachine?.sandboxId && plannerMachine.tokenId)
      const { sendThreadMessage } = await import('../lib/thread-continue')
      const clarification = 'OWNER_PLAN_CONTEXT_1276: keep the original acceptance criteria and the exact final newline in the plan.'
      const ownerNote = await sendThreadMessage(who.id, result.runId!, clarification)
      assert.deepEqual(ownerNote, { runId: result.runId, continued: false })
      const messages = (await pool.query('SELECT id,origin,"deliveredAt" FROM run_messages WHERE "runId"=$1 AND "userId"=$2 AND text=$3', [result.runId, who.id, clarification])).rows
      assert.equal(messages.length, 1)
      assert.equal(messages[0].origin, 'owner')
      assert.equal(messages[0].deliveredAt, null, 'a newly queued clarification must remain deliverable to the running planner')
      // The fixture now acknowledges native consumption before its synthetic
      // completion, as the real worker does when it reads a queued message.
      await pool.query('UPDATE run_messages SET "deliveredAt"=clock_timestamp() WHERE id=$1', [messages[0].id])
      const afterNote = await specState(who)
      assert.deepEqual([afterNote.task.id, afterNote.task.attemptId, afterNote.task.sourceEventId, afterNote.task.stage], [planned.task.id, planned.task.attemptId, planned.task.sourceEventId, 'spec'])
      assert.equal(afterNote.counts.executions, 0)
      assert.equal(afterNote.run.stopRequestedAt, null, 'an Owner plan clarification does not cancel its planner or start execution')

      const ready = await completeSpec(who, result.runId!)
      const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
      const { factoryBinding } = await import('../lib/factory/dispatch')
      const runtime = factoryRuntimeForBot(who.botId)
      await assert.rejects(runtime.store.apply(who.id, factoryBinding(ready.task), randomUUID(), { action: 'advance', stage: 'execute', reason: 'A model may not approve the plan' }), { code: 'factory_spec_approval_required' })
      const bypass = await steps.dispatchRun(who.id, { model: { harness: 'codex' as const }, issueId: who.issueId, repo: 'octo/repo', sourceEventId, needsSpec: false, note: 'Continue without clicking spec approval.', requestKey: `bypass:${randomUUID()}` }, undefined, who.botId) as { error?: string; runId?: string }
      assert.ok(bypass.error, JSON.stringify(bypass))
      assert.equal(bypass.runId, undefined)
      await assert.rejects(sendThreadMessage(who.id, result.runId!, 'Begin implementation now.'), { code: 'runInvalid' })
      const stillWaiting = await specState(who)
      assert.deepEqual([stillWaiting.task.id, stillWaiting.task.attemptId, stillWaiting.task.sourceEventId, stillWaiting.task.stage, stillWaiting.task.status], [ready.task.id, ready.task.attemptId, ready.task.sourceEventId, 'spec', 'passed'])
      assert.deepEqual(stillWaiting.counts, ready.counts, 'a generic retry or Owner follow-up cannot manufacture approval or an executor')

      const { createFactorySpecApproval } = await import('../lib/factory/spec-approval')
      const { automaticFactoryDispatch, factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
      const approve = createFactorySpecApproval(appPool, runtime.store, automaticFactoryDispatch(appPool))
      const sessionId = randomUUID()
      await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), who.id])
      const approval = { binding: { taskId: ready.task.id, revision: ready.task.revision }, eventId: randomUUID() }
      const apiLifecycle = await import('../lib/thread-lifecycle')
      const apiOwner = { id: who.id, [tokenWorkspace]: who.workspaceId }
      const enqueueFault = entry === 'not-sent' || entry === 'unconfirmed'
      const sends: string[] = []
      if (enqueueFault) {
        const { factoryCloudStageHandoff } = await import('../workflows/factory-stage/workflow')
        Object.defineProperty(factoryCloudStageHandoff, 'workflowId', { value: 'workflow//fixture//factoryHandoff', configurable: true })
        const before = handoffWorld
        const world = {
          specVersion: 6,
          async getDeploymentId() {
            assert.equal(this, world)
            if (entry === 'not-sent') throw new Error('fixture: registered SDK preflight refused deployment')
            return 'synthetic-deployment'
          },
          events: { async create(runId: string) {
            assert.equal(this, world.events)
            sends.push('create')
            return { run: { runId } }
          } },
          async queue() {
            assert.equal(this, world)
            sends.push('queue')
            throw new Error('fixture: dispatch acknowledgement lost')
          },
        }
        handoffWorld = world as unknown as typeof handoffWorld
        stageTransport = async (args, options) => {
          assert.equal(await apiLifecycle.deleteThread(apiOwner, args[2]), true)
          await realWorkflowStart(factoryCloudStageHandoff, args, options ?? { world: handoffWorld })
          assert.fail('this registered SDK invocation must fail')
        }
        t.after(() => {
          stageTransport = undefined
          handoffWorld = before
          Reflect.deleteProperty(factoryCloudStageHandoff, 'workflowId')
        })
      }
      const beforeHandoffs = stageHandoffs.length, previousEnqueue = factoryAutomaticRuntime.enqueue
      factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
      let replies: Awaited<ReturnType<typeof approve>>[]
      try { replies = await Promise.all([
        withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
        withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
      ]) }
      finally { factoryAutomaticRuntime.enqueue = previousEnqueue }
      assert.equal(replies.filter(reply => reply.replayed).length, 1)
      assert.equal(stageHandoffs.length, beforeHandoffs + 1, 'approval attempts one original handoff, including concurrent replay')
      const [handoffActor, previousRunId, implementationRunId] = stageHandoffs.at(-1)!
      assert.equal(previousRunId, result.runId)

      const [{ deleteThread: deleteOwned, restoreThread: restoreOwned }, { stopOwnedRun }] = await Promise.all([
        import('../lib/thread-lifecycle-owner'), import('../lib/run-control'),
      ])
      const ownership = { ownerId: who.id, workspaceId: who.workspaceId, runId: implementationRunId }
      const dispatchKey = randomUUID()
      await pool.query('UPDATE agent_runs SET "dispatchKey"=$2 WHERE id=$1', [implementationRunId, dispatchKey])
      const inspectQueue = async () => (await pool.query(`SELECT r.status,r.error,r."deletedAt",r."stopRequestedAt",
        r."explicitStopRequested",r."dispatchKey",r."dispatchFingerprint",r.thread_id AS "threadId",m."operationId",m."workerLeaseId",m."lifecycleAt",m.epoch,m.state
        FROM agent_runs r JOIN thread_machines m ON m."runId"=r.id WHERE r.id=$1`, [implementationRunId])).rows[0]
      const custody = await inspectQueue()
      if (enqueueFault) {
        assert.deepEqual(sends, entry === 'not-sent' ? [] : ['create', 'queue'])
        assert.ok(custody.deletedAt)
        assert.equal(custody.stopRequestedAt, null)
        assert.equal(custody.status, entry === 'not-sent' ? 'failed' : 'queued')
        assert.equal(custody.error, entry === 'not-sent' ? 'Cloud stage handoff could not be queued' : null)
        assert.equal(await apiLifecycle.restoreThread(apiOwner, implementationRunId), true)
        assert.equal((await inspectQueue()).status, custody.status, 'Undo never silently retries an unconfirmed or refused enqueue')
        assert.equal(stageHandoffs.length, beforeHandoffs + 1)
        return
      }
      assert.deepEqual([custody.status, custody.deletedAt, custody.stopRequestedAt, custody.state], ['queued', null, null, 'starting'])
      assert.equal(custody.dispatchKey, dispatchKey)
      assert.ok(custody.dispatchFingerprint)
      assert.equal(await deleteOwned(appPool, { ...ownership, workspaceId: randomUUID() }), null)
      assert.equal(await apiLifecycle.deleteThread({ ...apiOwner, id: 'foreign-owner' }, implementationRunId), null)
      const [{ factoryCloudStageHandoff }, { wakeTransport }, { THREAD_MACHINE_LIFETIME_MS },
        { threadMachineAction, ensureThreadMachine, threadMachineProvider }] = await Promise.all([
        import('../workflows/factory-stage/workflow'), import('../lib/workflow-wake'), import('../workflows/thread-machine/lifecycle'),
        import('../lib/cloud-computer/thread-machines'),
      ])
      const token = wakeTokens.threadMachine(implementationRunId)
      const previousResume = wakeTransport.resume
      wakeTransport.resume = async received => { clock.resume(received) }
      t.after(() => { wakeTransport.resume = previousResume })
      const workflow = () => factoryCloudStageHandoff(handoffActor, previousRunId, implementationRunId)
      const visibility = () => apiLifecycle.restoreThread(apiOwner, implementationRunId)
      if (entry === 'cancel-race') {
        assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
        assert.equal(await visibility(), true)
        const [{ handoffFactoryCloudStage }, transactions] = await Promise.all([
          import('../lib/factory/cloud-stage-handoff'), import('../lib/factory/transaction'),
        ])
        // Observe real APP queries; only delay Cancel's issue update while it owns the old Run.
        const cancelReached = Promise.withResolvers<void>(), allowCancel = Promise.withResolvers<void>()
        const cancelBinding = factoryBinding((await specState(who)).task)
        const cancel = withFactoryBackgroundWorkspace(appPool, who.id, { kind: 'task', id: cancelBinding.taskId }, async () => {
          const client = observe(await appPool.connect(), text => {
            if (text.includes("UPDATE issues i SET status='canceled'")) { cancelReached.resolve(); return allowCancel.promise }
          })
          try {
            await transactions.beginFactoryTransaction(client)
            const canceled = await runtime.store.apply(who.id, cancelBinding, randomUUID(), { action: 'cancel', reason: 'Owner cancelled restored work' }, client)
            await transactions.commitFactoryTransaction(client)
            return canceled
          } catch (error) { await transactions.rollbackFactoryTransaction(client); throw error }
          finally { transactions.forgetFactoryTransaction(client); client.release() }
        })
        void cancel.catch(() => undefined)
        const probedPool = (locks: string[]) => observedPool(text => {
          const held = text.match(/FOR (UPDATE OF [tr]|SHARE OF i)\b/)?.[1]
          if (held) locks.push(held)
        })
        const startLocks: string[] = [], handoffLocks: string[] = [], checks: Promise<unknown>[] = []
        const create = mock.method(threadMachineProvider, 'create', async () => assert.fail('cancelled owner cannot allocate'))
        const connect = mock.method(threadMachineProvider, 'connect', async () => assert.fail('cancelled owner cannot adopt'))
        t.after(() => { create.mock.restore(); connect.mock.restore() })
        try {
          await Promise.race([cancelReached.promise, cancel.then(() => assert.fail('Cancel did not reach its issue write'))])
          const before = Date.now() + THREAD_MACHINE_LIFETIME_MS
          checks.push(handoffFactoryCloudStage(probedPool(handoffLocks), handoffActor, previousRunId, implementationRunId, false, { before }))
          checks.push(assert.rejects(ensureThreadMachine(probedPool(startLocks), handoffActor, implementationRunId, undefined, undefined, false, before), { reason: 'owner_ended' }))
          void Promise.allSettled(checks)
          await waitFor(() => startLocks.length > 0 && handoffLocks.length > 0, 'both original-owner paths reached their first lock')
          assert.deepEqual([startLocks, handoffLocks], [['UPDATE OF t'], ['UPDATE OF t']], 'the same Factory Task fence precedes access to the issue on both clients')
          allowCancel.resolve()
          assert.equal((await cancel).task.status, 'cancelled')
          assert.deepEqual(await Promise.all(checks), [false, undefined])
          const order = ['UPDATE OF t', 'SHARE OF i', 'UPDATE OF r']
          assert.deepEqual([startLocks, handoffLocks], [order, [...order, 'UPDATE OF r']])
          const stopped = await inspectQueue()
          assert.ok(stopped.stopRequestedAt)
          assert.deepEqual({ ...stopped, stopRequestedAt: null }, custody, 'Cancel commits without a reservation or a second startup')
          assert.equal(stageHandoffs.length, beforeHandoffs + 1)
          assert.equal(create.mock.callCount() + connect.mock.callCount(), 0)
        } finally { allowCancel.resolve(); await Promise.allSettled([cancel, ...checks]) }
        return
      }
      const issueRevoked = entry === 'closed' || entry === 'legacy-closed'
      if (entry === 'superseded' || entry === 'delayed' || entry === 'expired' || issueRevoked) {
        // Each original lifetime begins independently of other fake-clock scenarios.
        const earlierClock = clock
        clock = fakeWorkflowRuntime(Date.now())
        t.after(() => { clock = earlierClock })
        // A real persisted review lease fixes the earliest cross-size handoff,
        // independently of the Workflow cap and the visibility Undo window.
        const lease = randomUUID()
        let reviewDeadline: number | undefined
        if (entry !== 'expired') {
          await recordNativeExit(result.runId!)
          const { size } = (await specState(who)).run.agentDefinition.taskCompute
          await pool.query(`UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{taskCompute,size}',to_jsonb($2::text)) WHERE id=$1`,
            [previousRunId, size === 'medium' ? 'large' : 'medium'])
          const { rows: [review] } = await pool.query<{ expiresAt: Date }>(`INSERT INTO coding_review_sessions
            (id,kind,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId","bindingId","sandboxId","machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt")
            SELECT $1,'terminal',m."issueId",m."runId",m."ownerId",m."workspaceId",m."deviceId",m."repoId",$3,$4,m."sandboxId",m.epoch,m."operationId",'session',$5,clock_timestamp()+interval '4 minutes'
            FROM thread_machines m WHERE m."runId"=$2 RETURNING "expiresAt"`, [lease, previousRunId, plannerMachine.tokenId, '1'.repeat(64), sessionId])
          reviewDeadline = review.expiresAt.getTime()
          const { Sandbox } = await import('e2b')
          const pause = mock.method(Sandbox, 'pause', async () => assert.fail('the live review lease must block provider pause'))
          t.after(() => pause.mock.restore())
          t.after(async () => { await pool.query('DELETE FROM coding_review_sessions WHERE id=$1', [lease]) })
        } else assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
        await clock.advanceTo(Date.now())
        let overdue = 0
        const now = mock.method(Date, 'now', () => clock.now() + overdue)
        t.after(() => now.mock.restore())
        const realStart = factoryAutomaticRuntime.start
        const start = mock.method(factoryAutomaticRuntime, 'start', async (...args: Parameters<typeof realStart>) => {
          assert.notEqual(args[1], implementationRunId, 'the obsolete execution cannot start a machine')
          return realStart(...args)
        })
        t.after(() => start.mock.restore())
        let finished = false
        const owner = workflow().finally(() => { finished = true })
        void owner.catch(() => undefined)
        const timers = clock.pendingTimers()
        await waitFor(() => clock.pendingTimers() > timers || finished, 'original owner reached its wait')
        if (finished) await owner
        assert.equal(finished, false)
        if (reviewDeadline !== undefined) assert.equal(clock.deadlines().at(-1), reviewDeadline, 'the original Workflow waits for the persisted lease deadline')
        if (entry === 'expired') {
          await clock.advance(THREAD_MACHINE_LIFETIME_MS + 1)
          await owner
          assert.equal(await visibility(), true, '30-day Undo remains a visibility operation after the 12h Workflow cap')
          await assert.rejects(threadMachineAction(appPool, handoffActor, implementationRunId, 'resume'), { reason: 'owner_ended' })
          assert.deepEqual(await inspectQueue(), custody)
          await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '31 days' WHERE "userId"=$1 AND "issueId"=$2`, [who.id, who.issueId])
          assert.equal(await visibility(), false, 'the stock 30-day visibility window still closes')
          assert.equal(await restoreOwned(appPool, ownership), null)
        } else if (entry === 'delayed') {
          assert.ok(reviewDeadline)
          wakeTransport.resume = async () => {}
          assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
          assert.equal(await visibility(), true)
          overdue = THREAD_MACHINE_LIFETIME_MS + 1
          await clock.advanceTo(reviewDeadline)
          await waitFor(() => finished, 'a delayed visible step rejects the original expired window even without seeing Delete')
          await owner
          assert.deepEqual(await inspectQueue(), custody)
        } else if (issueRevoked) {
          assert.ok(reviewDeadline)
          if (entry === 'legacy-closed') wakeTransport.resume = async () => {}
          assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
          if (entry === 'closed') {
            await waitFor(() => clock.pendingTimers() >= timers + 2, 'original owner observed the hidden queue')
            wakeTransport.resume = async () => {}
            const [{ actAs }, { updateIssueRelation }, { reviewSessionTransport }] = await Promise.all([
              import('../lib/acting-user'), import('../app/actions/issue-operations'), import('../lib/coding-workspace/review-sessions'),
            ])
            const close = mock.method(reviewSessionTransport, 'close', async () => undefined)
            t.after(() => close.mock.restore())
            const targetId = await anotherTask(who.id, 1801)
            const { rows: [issue] } = await pool.query('SELECT revision FROM issues WHERE id=$1', [who.issueId])
            const closed = await actAs(apiOwner, () => updateIssueRelation({ id: who.issueId, targetId, revision: issue.revision, kind: 'duplicate' }))
            assert.ok('issue' in closed && closed.issue.status === 'duplicate', JSON.stringify(closed))
            await waitFor(() => close.mock.calls.some(({ arguments: [target, ids] }) => target?.runId === previousRunId && ids?.includes(lease)),
              'the stock duplicate action revokes the exact synthetic review lease')
          } else {
            const { rows: [legacy] } = await pool.query(`UPDATE issues
              SET content=jsonb_set(content,'{attrs,orvilo}', '{"deletedAt":"2026-01-01T00:00:00Z"}')
              WHERE id=$1 RETURNING content#>>'{attrs,mikka,number}' AS number, content#>>'{attrs,orvilo,deletedAt}' AS "deletedAt"`, [who.issueId])
            assert.ok(legacy.number && legacy.deletedAt, 'the separately numbered modern attrs do not clear the legacy tombstone')
          }
          const hidden = await inspectQueue()
          await assert.rejects(stopOwnedRun(db, who.id, implementationRunId, true), { code: 'runNotFound' })
          await assert.rejects(threadMachineAction(appPool, handoffActor, implementationRunId, 'end', undefined, true), { status: 404 })
          assert.deepEqual(await inspectQueue(), hidden, 'revocation does not give stale Stop or End the custody')
          assert.equal(await visibility(), true, 'Undo restores the same history without authorization')
          await assert.rejects(threadMachineAction(appPool, handoffActor, implementationRunId, 'resume'), { reason: 'owner_ended' })
          await clock.advanceTo(reviewDeadline)
          await waitFor(() => finished, 'no generic start after authorization was revoked')
          await owner
          assert.deepEqual(await inspectQueue(), custody)
          assert.equal((await specState(who)).task.attemptId, replies[0].binding.attemptId, 'the same attempt lost authority without replacement')
        } else {
          assert.ok(reviewDeadline)
          assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
          await waitFor(() => clock.pendingTimers() >= timers + 2, 'existing owner saw Delete')
          assert.equal(await visibility(), true)
          await waitFor(() => clock.pendingTimers() >= timers + 3, 'existing owner saw Undo')
          assert.ok(clock.deadlines().slice(-3).every(at => at === reviewDeadline), 'Delete and Undo do not repin the original review deadline')
          assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
          const hidden = await inspectQueue()
          const { continueActiveFactoryRequest } = await import('../lib/factory/request-epoch')
          const request = 'Owner supplied a different request.'
          const event = await ownerSpecRequest(who, request)
          const replace = () => continueActiveFactoryRequest(appPool, who.id, implementationRunId, request, event)
          const enqueue = factoryAutomaticRuntime.enqueue
          factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
          try {
            assert.deepEqual(await Promise.all([replace(), replace()]), [true, true])
            await owner
            const next = await specState(who)
            const retired = await inspectQueue()
            assert.ok(retired.stopRequestedAt && hidden.deletedAt)
            assert.ok(hidden.lifecycleAt)
            assert.equal(retired.lifecycleAt, null, 'retiring the empty placeholder clears only its passive machine wake')
            assert.deepEqual({ ...retired, status: 'queued', state: 'starting', stopRequestedAt: null, lifecycleAt: hidden.lifecycleAt }, hidden,
              'the authenticated epoch settles only old empty custody without changing its tombstone or receipts')
            assert.deepEqual([retired.status, retired.state, retired.explicitStopRequested], ['stopped', 'ended', false])
            assert.notEqual(next.task.attemptId, replies[0].binding.attemptId)
            assert.deepEqual([next.task.id, next.task.status, next.run.status, next.run.continuesRunId, next.counts.executions, next.counts.runs],
              [ready.task.id, 'running', 'queued', implementationRunId, 2, 3])
            assert.deepEqual(stageHandoffs.at(-1), [handoffActor, implementationRunId, next.run.id])
            // The queued replacement is not an original approval. Its real
            // retention transaction must take the same order as browser Delete.
            const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
            const handoff = (database: PgPool) => handoffFactoryCloudStage(database, handoffActor, implementationRunId, next.run.id)
            const locks = (statements: string[]) => observedPool(text => {
              if (text.includes('FOR UPDATE OF r')) statements.push(text)
            })
            const handoffLocks: string[] = [], deleteLocks: string[] = [], racing: Promise<unknown>[] = []
            const [first, second] = [implementationRunId, next.run.id].sort()
            const startReplacement = mock.method(factoryAutomaticRuntime, 'start', async (...args: Parameters<typeof realStart>) => {
              assert.equal(args[1], next.run.id)
              return { state: 'running' as const }
            })
            try {
              const sqlAbort = Object.assign(new DatabaseError('synthetic SQL rollback', 0, 'error'), { code: '40P01' })
              await assert.rejects(handoff(observedPool(text => {
                if (text.includes('FOR UPDATE OF r')) throw sqlAbort
              })), error => error === sqlAbort)
              assert.equal(startReplacement.mock.callCount(), 0)
              const blocker = await pool.connect()
              try {
                await blocker.query('BEGIN')
                await blocker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [first])
                racing.push(handoff(locks(handoffLocks)), deleteOwned(locks(deleteLocks), { ...ownership, runId: next.run.id }))
                void Promise.allSettled(racing)
                await waitFor(() => handoffLocks.length > 0 && deleteLocks.length > 0, 'both real writers reached their Run locks')
                for (const statements of [handoffLocks, deleteLocks]) assert.match(statements[0], /ORDER BY r\.id FOR UPDATE OF r/)
                await blocker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE NOWAIT', [second])
              } finally { await blocker.query('ROLLBACK').finally(() => blocker.release()) }
              assert.deepEqual(await Promise.all(racing), [true, 'working'])
              assert.equal(startReplacement.mock.callCount(), 1)
            } finally {
              await Promise.allSettled(racing)
              startReplacement.mock.restore()
            }
            const { POST: mobileStop } = await import('../app/api/mobile/threads/[id]/stop/route')
            const stopAtAnchor = async () => {
              httpOwner = who.id; httpWorkspace = who.workspaceId
              try {
                const response = await mobileStop(new Request(`https://mikka.example/api/mobile/threads/${implementationRunId}/stop`, { method: 'POST' }),
                  { params: Promise.resolve({ id: implementationRunId }) })
                return { status: response.status, body: await response.json() }
              } finally { httpOwner = null; httpWorkspace = undefined }
            }
            const refusedAnchor = { status: 404, body: { error: 'runNotFound' } }
            assert.deepEqual(await stopAtAnchor(), refusedAnchor)
            // A recovery callback selected earlier can claim after retirement.
            // Lose its final write, leaving the real passive claim on old A.
            const { reconcileThreadMachine } = await import('../lib/cloud-computer/thread-lifecycle')
            const lostFinish = new Error('synthetic passive reconciliation write unavailable')
            const noProvider = mock.fn(async () => assert.fail('passive reconciliation must not reach a provider'))
            const observeOld = (database: PgPool, now: number) => reconcileThreadMachine(database, handoffActor, implementationRunId, {
              now: () => now, provider: { info: noProvider, findCreated: noProvider },
              park: noProvider, end: noProvider, acknowledgeStop: noProvider, stop: noProvider, recover: noProvider, settleAwake: noProvider,
            })
            await assert.rejects(observeOld(observe(appPool, text => {
              if (text.startsWith("UPDATE thread_machines SET lifecycle=(lifecycle-'reconcileId'-'reconcileUntil')")) throw lostFinish
            }), Date.now()), error => error === lostFinish)
            const { rows: [stranded] } = await pool.query<{ reconcileId: string | null; lifecycleAt: Date | null }>(`
              SELECT lifecycle->>'reconcileId' AS "reconcileId","lifecycleAt" FROM thread_machines WHERE "runId"=$1`, [implementationRunId])
            assert.ok(stranded?.reconcileId && stranded.lifecycleAt)
            assert.deepEqual(await inspectQueue(), { ...retired, lifecycleAt: stranded.lifecycleAt })
            assert.deepEqual(await stopAtAnchor(), refusedAnchor, 'stranded observer bookkeeping is not native custody or Stop authority')
            const afterStaleStop = (await specState(who)).run
            assert.deepEqual([afterStaleStop.id, afterStaleStop.status, afterStaleStop.stopRequestedAt], [next.run.id, 'queued', null],
              'interactive Stop on a hidden superseded anchor never reaches its visible replacement')
            assert.equal(await observeOld(appPool, stranded.lifecycleAt.getTime() + 1), false)
            assert.equal(noProvider.mock.callCount(), 0)
            assert.deepEqual(await inspectQueue(), retired, 'stock passive reconciliation clears its expired claim without changing custody')
            assert.equal(await visibility(), true, 'Undo exposes only stopped history, not a new start')
            assert.equal(await replace(), true)
            assert.deepEqual(await inspectQueue(), { ...retired, deletedAt: null })
            assert.deepEqual((await specState(who)).counts, next.counts, 'replay and Undo do not dispatch a third execution')
            assert.deepEqual(await stopAtAnchor(), { status: 200, body: { stoppedRunIds: [next.run.id] } },
              'a visible terminal anchor keeps normal BE-18 later-attempt Stop')
            assert.deepEqual(await inspectQueue(), { ...retired, deletedAt: null })
          } finally { factoryAutomaticRuntime.enqueue = enqueue }
        }
        assert.ok(start.mock.calls.every(call => call.arguments[1] !== implementationRunId))
        assert.equal(clock.created.filter(key => key === token).length, 1)
        assert.equal(stageHandoffs.length, beforeHandoffs + (entry === 'superseded' ? 2 : 1))
        return
      }
      const { sweepFactoryWatchdog } = await import('../lib/factory/watchdog')
      // Use the real stale threshold against the committed task, without
      // moving a DB clock or waiting 45 minutes. Restrict the sweep to this Run.
      const staleAt = new Date(Date.now() + 46 * 60_000)
      const watchdog = (beforeLock?: () => Promise<void>) => sweepFactoryWatchdog(appPool, {
        runtime: factoryRuntimeForBot,
        dispatch: async () => assert.fail('the watchdog may not dispatch a replacement'),
        wake: async () => assert.fail('the watchdog may not post a report for this control'),
        withWorkspace: async (userId, taskId, work) => {
          await beforeLock?.()
          return withFactoryBackgroundWorkspace(appPool, userId, { kind: 'task', id: taskId }, work)
        },
      }, staleAt, Date.now() + 10_000, { userId: who.id, runId: implementationRunId })
      for (const transport of ['owner', 'api'] as const) {
        if (transport === 'owner') {
          // The watchdog already selected this Run, but Delete wins its Run
          // lock before the watchdog's owned pass can write a stall or a Stop.
          const raced = await watchdog(async () => {
            const removed = await deleteOwned(appPool, ownership)
            assert.ok(removed && removed !== 'working')
            assert.equal(removed.threadId, custody.threadId)
          })
          assert.deepEqual([raced.scanned, raced.blocked, raced.failed], [1, 0, 0])
        } else assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
        const skipped = await watchdog()
        assert.deepEqual([skipped.scanned, skipped.blocked, skipped.failed], [0, 0, 0])
        const hidden = await inspectQueue()
        assert.ok(hidden.deletedAt, transport)
        assert.deepEqual({ ...hidden, deletedAt: null }, custody, transport + ' preserves the queue, deadline and receipts')
        await assert.rejects(stopOwnedRun(db, who.id, implementationRunId, true), { code: 'runNotFound' })
        await assert.rejects(threadMachineAction(appPool, handoffActor, implementationRunId, 'end', undefined, true), { status: 404 })
        assert.deepEqual(await inspectQueue(), hidden, 'delayed Machine End is not a Stop and cannot consume Undo custody')
        assert.equal(await restoreOwned(appPool, { ...ownership, ownerId: 'foreign-owner' }), null)
        const restored = transport === 'owner' ? await restoreOwned(appPool, ownership) : await apiLifecycle.restoreThread(apiOwner, implementationRunId)
        assert.ok(restored)
        assert.deepEqual(await inspectQueue(), custody, transport + ' restores visibility only')
      }
      const read = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
      const connect = threadMachineProvider.connect
      const barrierPool = { connect: () => appPool.connect(), query: async (statement: string, values: unknown[]) => {
        const result = await appPool.query(statement, values)
        if (statement.includes('SELECT r.* FROM agent_runs r') && values[0] === implementationRunId) { read.resolve(); await proceed.promise }
        return result
      } } as unknown as PgPool
      const raced = ensureThreadMachine(barrierPool, handoffActor, implementationRunId, undefined, undefined, false, Date.now() + THREAD_MACHINE_LIFETIME_MS)
      try {
        await Promise.race([read.promise, raced.then(() => assert.fail('reservation bypassed its preflight'))])
        const removed = await deleteOwned(appPool, ownership)
        assert.ok(removed && removed !== 'working')
        proceed.resolve()
        await assert.rejects(raced, { reason: 'hidden' })
        assert.deepEqual({ ...await inspectQueue(), deletedAt: null }, custody, 'Delete wins over an in-flight startup before the locked reservation')
      } finally { proceed.resolve(); await raced.catch(() => undefined) }

      const reserved = Promise.withResolvers<void>(), provision = Promise.withResolvers<void>()
      const provider = mock.method(threadMachineProvider, 'connect', async (...args: Parameters<typeof connect>) => {
        reserved.resolve(); await provision.promise
        return connect(...args)
      })
      const owner = workflow()
      void owner.catch(() => undefined)
      t.after(() => provider.mock.restore())
      try {
        await waitFor(() => clock.created.includes(token), 'same Workflow armed its original token while hidden')
        assert.equal(provider.mock.callCount(), 0)
        assert.equal(await visibility(), true)
        await Promise.race([reserved.promise, owner.then(() => assert.fail('Undo must let the existing owner reach provisioning'))])
        assert.ok((await inspectQueue()).workerLeaseId, 'a real provisioning reservation committed before the provider')
        assert.equal(await deleteOwned(appPool, ownership), 'working', 'a committed reservation wins over Delete')
      } finally { provision.resolve() }
      await owner
      assert.deepEqual(maintained.filter(id => id === implementationRunId), [implementationRunId], 'only the same original Workflow owns maintenance')
      assert.equal(stageHandoffs.length, beforeHandoffs + 1, 'Undo enqueues no replacement Workflow')
      const implementation = await specState(who)
      assert.equal(implementation.task.id, ready.task.id)
      assert.equal(implementation.task.sourceEventId, ready.task.sourceEventId)
      assert.deepEqual([implementation.task.stage, implementation.task.status, implementation.counts.approvals, implementation.counts.executions, implementation.counts.runs], ['execute', 'running', 1, 1, 2])
      assert.notEqual(implementation.task.attemptId, ready.task.attemptId)
      assert.notEqual(implementation.run.id, planned.run.id)
      assert.equal(implementation.run.kind, 'implement')
      assert.equal(implementation.run.agentDefinition.readOnly, undefined, 'real human approval removes the planner read-only grant for a fresh writable executor')
      assert.equal(implementation.run.agentDefinition.agentProfile.profileId, 'default', 'implementation is not given a Profile automatically')
      assert.equal(implementation.run.agentDefinition.profileOriginRunId, undefined)
      assert.equal(implementation.run.continuesRunId, null)
      assert.equal(implementation.run.sessionId, null, 'implementation cannot inherit the planner native session')
      // One task retains its VM; the independent executor takes custody with
      // new credentials, without inheriting the planner's native session.
      assert.equal(implementation.run.deviceId, plannerMachine.deviceId)
      assert.deepEqual((await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1', [planned.run.id])).rows[0], { state: 'ended', sandboxId: null }, 'the completed planner gives up the task machine')
      assert.deepEqual((await pool.query('SELECT "ownerId","workspaceId","botId","issueId","deviceId","repoId","sandboxId",state FROM thread_machines WHERE "runId"=$1', [implementation.run.id])).rows[0], {
        ownerId: who.id, workspaceId: who.workspaceId, botId: who.botId, issueId: who.issueId,
        deviceId: plannerMachine.deviceId, repoId: plannerMachine.repoId, sandboxId: plannerMachine.sandboxId, state: 'running',
      }, 'the executor owns this same task runtime after the real handoff')
      assert.equal(await deleteOwned(appPool, ownership), 'working', 'a queued Run with allocated custody is not reversible')
      const tokens = (await pool.query('SELECT id,"revokedAt" FROM device_tokens WHERE "boundDeviceId"=$1', [plannerMachine.deviceId])).rows
      assert.ok(tokens.find(token => token.id === plannerMachine.tokenId)?.revokedAt, 'the planner worker credential is revoked')
      const activeTokens = tokens.filter(token => token.revokedAt === null)
      assert.equal(activeTokens.length, 1)
      assert.notEqual(activeTokens[0].id, plannerMachine.tokenId, 'the executor receives a new worker credential')
      assert.equal(implementation.run.machineState, 'running')
      assert.equal(implementation.run.agentDefinition.repositoryAdmission?.authority, 'owner_credential')
      assert.equal(implementation.counts.publications, 1)
      const { rows: [publication] } = await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [implementation.run.id])
      assert.deepEqual(publication, { issueId: who.issueId, userId: who.id, identifier: taskIdentity.issuedIdentifier,
        branch: `mikka/${taskIdentity.issuedIdentifier.toLowerCase()}` })
      assert.equal(implementation.run.agentDefinition.repositoryAdmission.targetBranch, publication.branch)
      assert.equal((await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [who.issueId])).rows[0].issuedIdentifier, taskIdentity.issuedIdentifier,
        'planning, human approval and execution preserve the issued Task identifier')
      assert.match(implementation.run.prompt, /Factory implementation owns validation/)
      assert.match(implementation.run.prompt, /APPROVED_SPEC_CONTEXT_1276/, 'the fresh executor receives the actual approved plan content')
      assert.match(implementation.run.prompt, /OWNER_PLAN_CONTEXT_1276/, 'the fresh executor retains the Owner clarification consumed during planning')
      // Existing REST hides an allocated Run from lists but does not give up
      // its machine custody. The ordinary aged watchdog still owns that case.
      assert.equal(await apiLifecycle.deleteThread(apiOwner, implementationRunId), true)
      const allocated = await watchdog()
      assert.deepEqual([allocated.scanned, allocated.blocked, allocated.failed], [1, 1, 0])
      const afterAllocatedWatch = await inspectQueue()
      assert.ok(afterAllocatedWatch.stopRequestedAt)
      assert.equal(afterAllocatedWatch.state, 'running', 'the watchdog requests Stop; it does not usurp the worker custody')
      assert.equal((await threadMachineAction(appPool, handoffActor, implementationRunId, 'end', undefined, true)).state, 'ended',
        'interactive End still cleans actual allocated custody')
    } finally { /* nothing to restore */ }
  })

  await t.test('an intake-created pending cloud spec is dispatched in place, and a different source cannot replace it', async () => {
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const who = await person('cloud-pending-spec')
    const sourceEventId = await ownerSpecRequest(who)
    const runtime = factoryRuntimeForBot(who.botId)
    const routed = await runtime.store.route(who.id, { issueId: who.issueId, sourceEventId, eventId: randomUUID(), rationale: 'An intake requested a real specification.', needsSpec: true })
    const otherSource = await ownerSpecRequest(who, 'A distinct Owner request is not the existing spec source.')
    const refused = await steps.dispatchRun(who.id, { model: { harness: 'codex' as const }, issueId: who.issueId, repo: 'octo/repo', sourceEventId: otherSource, requestKey: `wrong-source:${randomUUID()}` }, undefined, who.botId) as { error?: string; runId?: string }
    assert.ok(refused.error, JSON.stringify(refused))
    assert.equal(refused.runId, undefined)
    const pending = await specState(who)
    assert.deepEqual([pending.task.id, pending.task.attemptId, pending.task.sourceEventId, pending.task.stage, pending.task.status], [routed.task.id, routed.task.attemptId, sourceEventId, 'spec', 'pending'])
    assert.deepEqual(pending.counts, { tasks: 1, attempts: 1, executions: 0, runs: 0, publications: 0, approvals: 0 })
    const key = `existing-spec:${randomUUID()}`
    // The existing task, rather than the caller's omitted flag, owns its stage.
    const input = { model: { harness: 'codex' as const }, issueId: who.issueId, repo: 'octo/repo', sourceEventId, requestKey: key }
    const result = await steps.dispatchRun(who.id, input, undefined, who.botId) as { runId?: string; error?: string }
    assert.ok(result.runId, JSON.stringify(result))
    const started = await specState(who)
    assert.deepEqual([started.task.id, started.task.attemptId, started.task.sourceEventId, started.task.stage, started.task.status], [routed.task.id, routed.task.attemptId, sourceEventId, 'spec', 'running'])
    assert.deepEqual([started.run.kind, started.run.agentDefinition.readOnly], ['plan', true])
    assert.deepEqual(started.counts, { tasks: 1, attempts: 1, executions: 0, runs: 1, publications: 0, approvals: 0 })
    const replay = await steps.dispatchRun(who.id, input, undefined, who.botId) as { runId?: string }
    assert.equal(replay.runId, result.runId)
    assert.deepEqual((await specState(who)).counts, started.counts, 'a resend cannot create a second plan or replace the pending task')
  })
})
