// A person's own E2B key is enough for cloud runs: with 运行位置 云端 (decision 2026-11-02-1400), a bot with
// no cloud runtime gets one when a run is dispatched, once. No key: never the cloud. MIKKA_CLOUD_COMPUTER_TASKS=0 turns it off. Real PostgreSQL;
// only the E2B calls (waking the computer, starting its worker, creating each thread's own
// machine) and the start of the thread machine's lifecycle workflow are replaced;
// Coordinator wakes are observed without running a separate inbox consumer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import type { Pool as PgPool } from 'pg'
import type { PausedPlannerReuse } from '../lib/cloud-computer/paused-predecessor-maintenance'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedPersonalWorkspace } from './support/workspace-admin-db'
import { connectGitHub, githubAppStub, recordPushGrant } from './support/github-app-stub'
import { fakeThreadMachines } from './support/thread-machine-fake'
import { isolateCoordinatorWakes } from './support/coordinator-wake'
import { addFactoryVisualEvidence } from './helpers/factory-visual-evidence'

mock.module('@/lib/intl/i18n-server',{namedExports:{getLocale:async()=> 'en',getTranslations:async()=> (key:string)=> key}})
mock.module('@/lib/server-runtime/headers',{namedExports:{cookies:async()=>({get:()=>undefined}),headers:async()=>new Headers()}})
let httpOwner: string | null = null
mock.module(new URL('../lib/api-auth.ts',import.meta.url).href,{namedExports:{auth:{api:{getSession:async()=>httpOwner?{user:{id:httpOwner,email:`${httpOwner}@example.test`,name:"Fixture owner"}}:null}},apiWorkspaceAllowed:()=>true}})

const harnesses = [{ harness: 'codex', installed: true, subscriptionBroker: true, computerBroker: true }]

test('cloud runs: the bot runtime is created on dispatch, once; the kill switch falls back to the card', { skip: !dbUrl }, async t => {
  // This suite uses the Community native path, even on a Cloud-configured runner.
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
  let lifecycleStarts = 0
  const stageHandoffs: [{userId:string;workspaceId:string},string|null,string][] = []
  mock.module('workflow/api', { namedExports: { start: async (workflow: {name:string}, args: unknown[]) => { lifecycleStarts++; if (workflow.name === 'factoryCloudStageHandoff') stageHandoffs.push(args as typeof stageHandoffs[number]); return { runId: 'synthetic-workflow' } } } })
  // No Decision call selects a Profile any more (decision 2026-11-15-1630);
  // an unexpected one fails loudly instead of reaching a real provider.
  mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, { namedExports: {
    invokeDecision: async (purpose: string) => { assert.fail(`unexpected Decision call: ${purpose}`) },
  } })
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const threadMachines = await fakeThreadMachines(pool, [{ harness: 'codex', installed: true, subscriptionBroker: true, toolApproval: true }])
  // The person's live authorized repository list, as GitHub would answer their own token.
  const github = githubAppStub()
  let githubAccount = 9_500_000
  const steps = await import('../workflows/coordinator/steps')
  const { botRuntimeProvisioner } = await import('../lib/computer/auto-runtime')
  const { ensureBotRuntime } = await import('../lib/computer/bot-runtime')
  const { pool: appPool } = await import('../lib/db')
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
    const { db } = await import('../lib/db')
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
  const normalSpecEntries = [
    ['coordinator', null], ['desktop', null], ['http', null],
    ['coordinator', 'remote-alias'], ['coordinator', 'older-writable-archive'],
    ['coordinator', 'expired-lease'], ['coordinator', 'changed-custody'],
    ['coordinator', 'sibling-order'], ['coordinator', 'sibling-tie'], ['coordinator', 'sibling-ahead'],
    ['coordinator', 'owner-ended-planner'], ['coordinator', 'bound-alternate'], ['coordinator', 'provider-gone-after-transfer'],
  ] as const
  for (const [index, [entry, scenario]] of normalSpecEntries.entries()) await t.test(scenario ? `approved native handoff: ${scenario}`
    : `normal ${entry} cloud needsSpec starts a genuine plan without publication authority`, async () => {
    const nonReuse = scenario === 'remote-alias' || scenario === 'older-writable-archive' ? scenario : null
    // The writable executor must receive its own branch; changing document
    // metadata after creation cannot rename the already issued CLOU-7.
    const who = await person(`cloud-spec-${scenario ?? entry}`, true, 1201 + index)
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
        result = await (entry === 'coordinator'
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
      if (entry === 'http') return

      const { rows: [plannerMachine] } = await pool.query(`SELECT m."sandboxId",m."deviceId",m."repoId",token.id AS "tokenId"
        FROM thread_machines m JOIN device_tokens token ON token."boundDeviceId"=m."deviceId" AND token."revokedAt" IS NULL
        WHERE m."runId"=$1`, [result.runId])
      assert.ok(plannerMachine?.sandboxId && plannerMachine.tokenId)
      const { sendThreadMessage } = await import('../lib/thread-continue')
      // Desktop plans can submit and be approved without repository-only clarifications.
      if (entry !== 'desktop') {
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
      }

      const ready = await completeSpec(who, result.runId!)
      const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
      const { factoryBinding } = await import('../lib/factory/dispatch')
      const runtime = factoryRuntimeForBot(who.botId)
      await assert.rejects(runtime.store.apply(who.id, factoryBinding(ready.task), randomUUID(), { action: 'advance', stage: 'execute', reason: 'A model may not approve the plan' }), { code: 'factory_spec_approval_required' })
      if (entry !== 'desktop') {
        const bypass = await steps.dispatchRun(who.id, { model: { harness: 'codex' as const }, issueId: who.issueId, repo: 'octo/repo', sourceEventId, needsSpec: false, note: 'Continue without clicking spec approval.', requestKey: `bypass:${randomUUID()}` }, undefined, who.botId) as { error?: string; runId?: string }
        assert.ok(bypass.error, JSON.stringify(bypass))
        assert.equal(bypass.runId, undefined)
        await assert.rejects(sendThreadMessage(who.id, result.runId!, 'Begin implementation now.'), { code: 'runInvalid' })
      }
      const stillWaiting = await specState(who)
      assert.deepEqual([stillWaiting.task.id, stillWaiting.task.attemptId, stillWaiting.task.sourceEventId, stillWaiting.task.stage, stillWaiting.task.status], [ready.task.id, ready.task.attemptId, ready.task.sourceEventId, 'spec', 'passed'])
      assert.deepEqual(stillWaiting.counts, ready.counts, 'a generic retry or Owner follow-up cannot manufacture approval or an executor')

      const { createFactorySpecApproval } = await import('../lib/factory/spec-approval')
      const { automaticFactoryDispatch, factoryAutomaticRuntime } = await import('../lib/factory/automatic-dispatch')
      const approve = createFactorySpecApproval(appPool, runtime.store, automaticFactoryDispatch(appPool))
      const sessionId = randomUUID()
      await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [sessionId, randomUUID(), who.id])
      const approval = { binding: { taskId: ready.task.id, revision: ready.task.revision }, eventId: randomUUID() }
      const { handoffFactoryCloudStage } = await import('../lib/factory/cloud-stage-handoff')
      const { ensureThreadMachine, threadMachineProvider, retainThreadMachineForHandoff, threadMachineAction } = await import('../lib/cloud-computer/thread-machines')
      const { reconcileThreadMachine } = await import('../lib/cloud-computer/thread-lifecycle')
      const actor = { userId: who.id, workspaceId: who.workspaceId }, planner = result.runId!
      const readMachine = async (runId: string) => (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [runId])).rows[0]
      // An existing APP transaction gives the stock park writer only the
      // fixture provider acknowledgment (no out-of-transaction snapshot).
      const park = await appPool.connect()
      try {
        await park.query('BEGIN')
        await factoryAutomaticRuntime.park(appPool, actor, planner, undefined, park)
        await park.query('COMMIT')
      } catch (error) { await park.query('ROLLBACK'); throw error }
      finally { park.release() }
      assert.equal((await readMachine(planner)).state, 'paused')
      let sibling: string | null = null
      const siblingPriority = scenario === 'sibling-tie' ? 0 : scenario === 'sibling-ahead' ? 1 : null
      if (scenario === 'sibling-order' || scenario === 'bound-alternate' || siblingPriority !== null) {
        const threadId = randomUUID(), deviceId = randomUUID(), repoId = randomUUID()
        sibling = randomUUID()
        // A normal sibling Fork has its own durable Thread, device and repo.
        // Seed just that observed runtime state; approval and adoption are real.
        await pool.query(`INSERT INTO threads (id,workspace_id,owner_id,bot_id,environment_id,issue_id)
          SELECT $1,t.workspace_id,t.owner_id,t.bot_id,t.environment_id,t.issue_id FROM threads t JOIN agent_runs r ON t.id=r.thread_id WHERE r.id=$2`, [threadId, planner])
        await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled) VALUES ($1,$2,'Fixture Fork','cloud',true)`, [deviceId, who.id])
        await pool.query(`INSERT INTO device_repos (id,"userId","deviceId","repoPath","remoteUrl")
          SELECT $1,"userId",$2,"repoPath","remoteUrl" FROM device_repos WHERE id=$3`, [repoId, deviceId, plannerMachine.repoId])
        await pool.query(`INSERT INTO agent_runs (id,"userId","workspaceId","issueId","botId","agentId","deviceId","deviceRepoId",thread_id,
          "parentRunId","threadRelation",kind,status,prompt,"agentDefinition","startedAt")
          SELECT $1,"userId","workspaceId","issueId","botId","agentId",$2,$3,$4,id,'fork','plan','running','Concurrent read-only Fork',"agentDefinition",now()
          FROM agent_runs WHERE id=$5`, [sibling, deviceId, repoId, threadId, planner])
        await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","issueId","botId","repoId","deviceId","snapshotId","operationId",state,"sandboxId","lifecycleAt")
          VALUES ($1,$2,$3,$4,$5,$6,$7,'codex',$8,'running',$9,NULL)`,
        [sibling, who.id, who.workspaceId, who.issueId, who.botId, repoId, deviceId, randomUUID(), `fixture-sibling-${sibling}`])
        await pool.query(`UPDATE thread_machines SET "lastActiveAt"=now()-interval '2 minutes' WHERE "runId"=$1`, [planner])
      }
      const siblingActivity = sibling && (await readMachine(sibling)).lastActiveAt
      // The real maintenance writer commits before reaching the fake transport.
      let release!: () => void, entered!: () => void
      const refreshHold = new Promise<void>(resolve => { release = resolve })
      const connecting = new Promise<void>(resolve => { entered = resolve })
      const unavailable = new Error('Fixture maintenance transport closed')
      const refresh = ensureThreadMachine(appPool, actor, planner, { ...threadMachineProvider,
        connect: async sandboxId => {
          assert.equal(sandboxId, plannerMachine.sandboxId)
          entered()
          await refreshHold
          throw unavailable
        },
      }, undefined, true).then(() => null, (error: unknown) => error)
      const beforeHandoffs = stageHandoffs.length, previousEnqueue = factoryAutomaticRuntime.enqueue
      let approvedHandoff: typeof stageHandoffs[number], bound: PausedPlannerReuse | undefined
      try {
        await Promise.race([connecting, refresh.then(error => { throw error ?? new Error('Maintenance did not reach the fake transport') })])
        const lease = await readMachine(planner)
        assert.equal(lease.state, 'paused')
        assert.ok(lease.workerLeaseId && lease.workerLeaseUntil.getTime() > Date.now())
        if (siblingActivity) assert.ok(siblingActivity > lease.lastActiveAt, 'the stock park touch must supersede the old planner rank')
        factoryAutomaticRuntime.enqueue = threadMachines.enqueueDurable
        const replies = await Promise.all([
          withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
          withFactoryBackgroundWorkspace(pool, who.id, { kind: 'task', id: ready.task.id }, () => approve({ userId: who.id, sessionId }, approval)),
        ])
        assert.equal(replies.filter(reply => reply.replayed).length, 1)
        assert.equal(stageHandoffs.length, beforeHandoffs + 1, 'approval queues one durable host handoff, including concurrent replay')
        approvedHandoff = stageHandoffs.at(-1)!
        const [handoffActor, previousRunId, implementationRunId] = approvedHandoff
        assert.equal(previousRunId, planner)
        const { ComputerError } = await import('../lib/computer/store')
        const { rows: [original] } = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [planner])
        const initial = await specState(who), reservation = await readMachine(implementationRunId)
        const takeHold = (reply: Awaited<ReturnType<typeof handoffFactoryCloudStage>>, retryAt: number) => {
          assert.ok(typeof reply === 'object' && reply.reuse)
          assert.equal(reply.retryAt, retryAt)
          assert.deepEqual([reply.reuse.predecessorRunId, reply.reuse.targetRunId, reply.reuse.targetOperationId, reply.reuse.sandboxId,
            reply.reuse.operationId, reply.reuse.epoch, reply.reuse.workerLeaseId, reply.reuse.approval.approvalEventId],
          [planner, implementationRunId, reservation.operationId, lease.sandboxId, lease.operationId, lease.epoch, lease.workerLeaseId, approval.eventId])
          if (bound) assert.deepEqual(reply.reuse, bound)
          return reply.reuse
        }
        assert.equal(initial.run.status, 'queued')
        if (entry === 'desktop') {
          const { botWorkspacePath } = await import('../lib/computer/bot-workspace')
          const { rows } = await pool.query(`SELECT "userId","repoPath","remoteUrl" FROM device_repos WHERE id=ANY($1::uuid[])`,
            [[initial.run.deviceRepoId, plannerMachine.repoId]])
          assert.equal(rows.length, 2, 'the owned desktop has two real repo rows, not a missing repository')
          assert.ok(rows.every(repo => repo.userId === who.id && repo.repoPath === botWorkspacePath(who.botId) && repo.remoteUrl === null))
          assert.equal(lease.templateKind, 'desktop')
        }
        const setFixturePlacement = (source: object, target: object) => pool.query(`UPDATE agent_runs
          SET "agentDefinition"=CASE id WHEN $1::uuid THEN $3::jsonb ELSE $4::jsonb END WHERE id IN ($1,$2)`,
        [planner, implementationRunId, source, target])
        const sku = (size: 'small' | 'medium') => ({ provider: 'e2b', size })
        const producer = { ...original.agentDefinition, taskCompute: sku('medium') }
        try {
          if (nonReuse) {
            await setFixturePlacement(producer, { ...initial.run.agentDefinition, taskCompute: sku('medium') })
            const { rows: [targetRepo] } = await pool.query<{ repoPath: string; remoteUrl: string }>(
              'SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1', [initial.run.deviceRepoId])
            const { rows: [sourceRepo] } = await pool.query<{ repoPath: string; remoteUrl: string }>(
              'SELECT "repoPath","remoteUrl" FROM device_repos WHERE id=$1', [plannerMachine.repoId])
            assert.notEqual(initial.run.deviceRepoId, plannerMachine.repoId, 'the queue and held VM have separate repository rows')
            assert.deepEqual(sourceRepo, targetRepo)
            let restoreAlias = false
            const unexpectedStart = mock.method(factoryAutomaticRuntime, 'start', async () => assert.fail('source compatibility is a read, not permission to start'))
            try {
              if (nonReuse === 'remote-alias') {
                const bare = sourceRepo.remoteUrl.replace(/\.git$/, '')
                const alias = bare === sourceRepo.remoteUrl ? `${bare}.git` : bare
                assert.notEqual(alias, targetRepo.remoteUrl)
                assert.equal(normalizeRepository(alias).key, targetRepo.repoPath)
                await pool.query('UPDATE device_repos SET "remoteUrl"=$2 WHERE id=$1', [plannerMachine.repoId, alias])
                restoreAlias = true
              } else {
                // Seed an older, normally scoped writable archive candidate, not
                // a provider result. The actual picker skips the read-only plan.
                const older = randomUUID()
                await pool.query(`INSERT INTO agent_runs (id,"userId","workspaceId","issueId","botId","agentId","deviceId","deviceRepoId",
                  kind,status,prompt,"agentDefinition","createdAt","finishedAt")
                  SELECT $1,"userId","workspaceId","issueId","botId","agentId","deviceId","deviceRepoId",
                    'implement','succeeded','Previous writable fixture',$3,"createdAt"-interval '2 hours',"createdAt"-interval '1 hour'
                  FROM agent_runs WHERE id=$2`, [older, planner, { harness: 'codex', readOnly: false, taskCompute: sku('small') }])
                await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","issueId","botId","repoId","snapshotId","operationId",state,lifecycle)
                  VALUES ($1,$2,$3,$4,$5,$6,'codex',$7,'ended','{"portableWorkspaceCapture":"ready"}')`,
                [older, who.id, who.workspaceId, who.issueId, who.botId, plannerMachine.repoId, randomUUID()])
                const { previousTaskComputeSource } = await import('../lib/cloud-computer/task-compute-provider')
                const actual = await previousTaskComputeSource(pool, { ownerId: who.id, workspaceId: who.workspaceId,
                  issueId: who.issueId, runId: implementationRunId, repositoryKey: targetRepo.repoPath })
                assert.deepEqual([actual?.runId, actual?.size, actual?.capture], [older, 'small', 'ready'])
              }
              assert.equal(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId), false,
                'the existing park refusal owns a non-reuse path')
              assert.equal(unexpectedStart.mock.callCount(), 0)
              const refused = await specState(who)
              assert.deepEqual([refused.run.status, refused.run.stopReason], ['failed', 'device_lost'], 'the unproven reuse keeps the stock refusal')
              assert.deepEqual(await readMachine(implementationRunId), reservation)
              assert.deepEqual(await readMachine(planner), lease)
            } finally {
              unexpectedStart.mock.restore()
              if (restoreAlias) await pool.query('UPDATE device_repos SET "remoteUrl"=$2 WHERE id=$1', [plannerMachine.repoId, sourceRepo.remoteUrl])
            }
            return
          }
          // Only repository tasks participate in portable cross-SKU placement.
          if (entry !== 'desktop' && !scenario) {
            await setFixturePlacement(producer, { ...initial.run.agentDefinition, taskCompute: sku('small') })
            const crossSize = await specState(who)
            await assert.rejects(handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId), error =>
              error instanceof ComputerError && error.constructor === ComputerError && error.status === 409 &&
              error.message === 'Only an idle unclaimed thread can pause; an active run keeps its lease',
            'a different SKU takes the independent archive park and preserves its ordinary busy refusal')
            assert.deepEqual(await specState(who), crossSize)
            assert.deepEqual(await readMachine(implementationRunId), reservation)
            assert.deepEqual(await readMachine(planner), lease)
          }
          await setFixturePlacement(producer, { ...initial.run.agentDefinition, taskCompute: sku('medium') })
          const before = await specState(who)
          const exitSibling = async (id: string) => {
            await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [id])
            await recordNativeExit(id)
          }
          if (sibling && siblingPriority !== null) await exitSibling(sibling)
          if (scenario === 'expired-lease' || scenario === 'changed-custody' || siblingPriority !== null) {
            const { PausedPredecessorMaintenance } = await import('../lib/cloud-computer/paused-predecessor-maintenance')
            const park = factoryAutomaticRuntime.park
            let observed: number | undefined
            const interpose = mock.method(factoryAutomaticRuntime, 'park', async (...args: Parameters<typeof park>) => {
              const [, , source, , client] = args
              assert.ok(client)
              if (scenario === 'expired-lease') {
                await client.query('SELECT 1 FROM agent_runs WHERE id=$1 FOR UPDATE', [source])
                const shortened = await client.query(`UPDATE thread_machines SET "workerLeaseUntil"=clock_timestamp()+interval '2 seconds'
                  WHERE "runId"=$1 AND "workerLeaseId"=$2`, [source, lease.workerLeaseId])
                assert.equal(shortened.rowCount, 1)
              }
              try { await park(...args) }
              catch (error) {
                assert.ok(error instanceof PausedPredecessorMaintenance && error.retryAt > Date.now(), 'stock park observed the exact still-live lease')
                assert.equal(error.fence.workerLeaseId, lease.workerLeaseId)
                if (scenario === 'expired-lease') {
                  await client.query('SELECT pg_sleep_until($1::timestamptz)', [new Date(error.retryAt + 50)])
                  assert.ok(Date.now() > error.retryAt)
                } else if (scenario === 'changed-custody') {
                  const changed = await client.query(`UPDATE thread_machines SET "operationId"=$2,"workerLeaseId"=$3,epoch=epoch+1 WHERE "runId"=$1`,
                    [source, randomUUID(), randomUUID()])
                  assert.equal(changed.rowCount, 1, 'fixture advances the incarnation on the same executor before preview')
                } else {
                  const ranked = await client.query(`UPDATE thread_machines SET "lastActiveAt"=now()+$2::int*interval '1 millisecond'
                    WHERE "runId"=$1`, [sibling, siblingPriority])
                  assert.equal(ranked.rowCount, 1, 'the eligible running mark ties or outranks the hypothetical park')
                }
                observed = error.retryAt
                throw error
              }
            })
            const start = mock.method(factoryAutomaticRuntime, 'start', async () => assert.fail('maintenance preview must not allocate'))
            try {
              const result = await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId)
              assert.ok(observed)
              assert.equal(start.mock.callCount(), 0)
              assert.deepEqual(await readMachine(implementationRunId), reservation)
              assert.deepEqual(await readMachine(planner), lease, 'the held preview did not publish any changes')
              if (scenario !== 'expired-lease') {
                assert.equal(result, false)
                const refused = await specState(who)
                assert.deepEqual([refused.run.status, refused.run.stopReason], ['failed', 'device_lost'])
                return
              }
              bound = takeHold(result, observed) // The exact expired observation queues a bound durable retry.
              assert.deepEqual(await specState(who), before)
            } finally { start.mock.restore(); interpose.mock.restore() }
          }
          if (sibling) assert.equal(await retainThreadMachineForHandoff(appPool, actor, sibling, implementationRunId), false,
            'the real running-retention writer refuses a nonterminal Fork')
          for (const step of sibling ? [0, 1, 2] : [0, 1]) {
            if (sibling && step === 1) await exitSibling(sibling)
            if (sibling && step === 2) await pool.query(`UPDATE thread_machines SET state='paused' WHERE "runId"=$1`, [sibling])
            const siblingBefore = sibling && await readMachine(sibling)
            if (step === 1) {
              await reconcileThreadMachine(appPool, actor, planner, { provider: { info: async sandboxId => {
                assert.equal(sandboxId, lease.sandboxId)
                return { state: 'paused', endAt: null }
              } } })
            }
            const maintained = await readMachine(planner)
            if (step > 0) assert.equal(maintained.lifecycle.phase, 'provisioning', 'stock lifecycle annotates but does not own the maintenance lease')
            assert.deepEqual([maintained.workerLeaseId, maintained.sandboxId], [lease.workerLeaseId, lease.sandboxId])
            bound = takeHold(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId), lease.workerLeaseUntil.getTime())
            if (!scenario && step === 0) bound = takeHold(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId, false, bound),
              lease.workerLeaseUntil.getTime())
            assert.deepEqual(await specState(who), before, 'the approved attempt stays queued without failure')
            assert.deepEqual(await readMachine(implementationRunId), reservation, 'the target does not acquire a worker lease')
            assert.deepEqual(await readMachine(planner), maintained, 'the original maintenance owner and sandbox stay untouched')
            if (sibling) assert.deepEqual(await readMachine(sibling), siblingBefore, 'preview leaves the Fork untouched')
          }
          if (sibling) await pool.query(`UPDATE thread_machines SET state='running' WHERE "runId"=$1`, [sibling])
          if (scenario === 'owner-ended-planner') {
            await threadMachineAction(appPool, actor, planner, 'end')
            const retired = await readMachine(planner)
            assert.deepEqual([retired.state, retired.lifecycle.phase, retired.lifecycle.transferredAt],
              ['ended', 'retired', undefined], 'normal termination before adoption does not create a transfer receipt')
          }
        } finally { await setFixturePlacement(original.agentDefinition, initial.run.agentDefinition) }
      } finally {
        factoryAutomaticRuntime.enqueue = previousEnqueue
        release()
        assert.equal(await refresh, unavailable)
      }
      assert.equal((await readMachine(planner)).workerLeaseId, null, 'stock maintenance cleanup releases its own lease')
      const [handoffActor, previousRunId, implementationRunId] = approvedHandoff
      assert.ok(bound)
      const held = bound
      const retry = () => handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId, false, held)
      const noNewMachine = mock.method(threadMachineProvider, 'create', async () => assert.fail('exact handoff must not allocate'))
      try {
        if (scenario === 'owner-ended-planner' || scenario === 'bound-alternate') {
          const noConnect = mock.method(threadMachineProvider, 'connect', async () => assert.fail('lost custody must not connect'))
          const park = factoryAutomaticRuntime.park
          const newer = mock.method(factoryAutomaticRuntime, 'park', async (...args: Parameters<typeof park>) => {
            await park(...args)
            if (sibling) await pool.query(`UPDATE thread_machines SET "lastActiveAt"=clock_timestamp() WHERE "runId"=$1`, [sibling])
          })
          try {
            assert.equal(await retry(), false)
            const refused = await specState(who)
            assert.deepEqual([refused.run.status, refused.run.stopReason], ['failed', 'device_lost'])
            assert.deepEqual([(await readMachine(implementationRunId)).operationId, (await readMachine(implementationRunId)).sandboxId], [held.targetOperationId, null])
            if (sibling) assert.deepEqual([(await readMachine(sibling)).sandboxId, (await readMachine(sibling)).lifecycle], [`fixture-sibling-${sibling}`, {}])
            assert.equal(noConnect.mock.callCount(), 0)
          } finally { newer.mock.restore(); noConnect.mock.restore() }
          return
        }
        if (scenario === 'provider-gone-after-transfer') {
          const { threadLifecycleProvider } = await import('../lib/cloud-computer/thread-lifecycle-provider')
          const snapFlag = process.env.MIKKA_THREAD_SNAPSHOTS
          process.env.MIKKA_THREAD_SNAPSHOTS = '1'
          const noRestore = mock.method(threadLifecycleProvider, 'createFromSnapshot', async () => assert.fail('exact handoff must not restore a replacement'))
          const noImageDelete = mock.method(threadLifecycleProvider, 'deleteSnapshot', async () => assert.fail('the adopted target still owns this snapshot reference'))
          const gone = mock.method(threadMachineProvider, 'connect', async (sandboxId: string) => {
            assert.equal(sandboxId, held.sandboxId)
            throw Object.assign(new Error('Fixture provider lost original VM'), { status: 404 })
          })
          try {
            await pool.query(`UPDATE thread_machines SET "snapshotState"='ready',"filesystemSnapshotId"='fixture-image' WHERE "runId"=$1`, [planner])
            await assert.rejects(retry(), /Retained task machine unavailable/)
            assert.equal(gone.mock.callCount(), 1)
            assert.equal(noRestore.mock.callCount(), 0)
            const transferred = await readMachine(planner), committed = await readMachine(implementationRunId)
            assert.equal(transferred.lifecycle.phase, 'transferred')
            assert.ok(transferred.lifecycle.transferredAt)
            assert.deepEqual([committed.operationId, committed.sandboxId, committed.workerLeaseId], [held.targetOperationId, held.sandboxId, null])
            await threadMachineAction(appPool, actor, planner, 'end')
            const retired = await readMachine(planner)
            assert.deepEqual([retired.lifecycle.phase, retired.lifecycle.transferredAt, retired.operationId],
              ['retired', transferred.lifecycle.transferredAt, transferred.operationId])
            assert.notEqual(retired.operationId, held.targetOperationId, 'the old planner operation is a real but unrelated destination fence')
            assert.equal(await handoffFactoryCloudStage(appPool, handoffActor, previousRunId, implementationRunId, false,
              { ...held, targetOperationId: retired.operationId }), false)
            assert.equal(gone.mock.callCount(), 1, 'the nonmatching fence never connects to the adopted target')
            assert.deepEqual(await readMachine(implementationRunId), committed)
            assert.equal(noImageDelete.mock.callCount(), 0)
          } finally {
            gone.mock.restore(); noRestore.mock.restore(); noImageDelete.mock.restore()
            if (snapFlag === undefined) delete process.env.MIKKA_THREAD_SNAPSHOTS
            else process.env.MIKKA_THREAD_SNAPSHOTS = snapFlag
          }

          const { REGISTRATION_COMPLETE } = await import('../lib/computer/registration-command')
          const realConnect = threadMachineProvider.connect
          let usedBeforeFinish = false
          const partial = mock.method(threadMachineProvider, 'connect', async (...args: Parameters<typeof realConnect>) => {
            const sandbox = await realConnect(...args)
            const commands = sandbox.commands as unknown as { run(...args: unknown[]): Promise<{ stdout: string }> }
            const realRun = commands.run.bind(commands)
            commands.run = async (...input) => {
              const output = await realRun(...input)
              if (!output.stdout.split('\n').includes(REGISTRATION_COMPLETE)) return output
              usedBeforeFinish = true
              return { ...output, stdout: '' }
            }
            return sandbox
          })
          const workerEvidence = async () => (await pool.query(`SELECT count(*)::int AS issued,
            count(*) FILTER (WHERE t."revokedAt" IS NULL AND t."lastUsedAt" IS NOT NULL)::int AS used,
            count(*) FILTER (WHERE t."revokedAt" IS NULL AND t."lastUsedAt" IS NOT NULL AND t."createdAt"<m."lastActiveAt")::int AS completed
            FROM thread_machines m JOIN device_tokens t ON t."boundDeviceId"=m."deviceId" AND t."boundWorkspaceId"=m."workspaceId" AND t."userId"=m."ownerId"
            WHERE m."runId"=$1 AND t.name='Thread worker'`, [implementationRunId])).rows[0]
          const observeRunning = async () => {
            const due = (await readMachine(implementationRunId)).lifecycleAt as Date
            assert.ok(due instanceof Date && Number.isFinite(due.getTime()))
            await reconcileThreadMachine(appPool, actor, implementationRunId, {
              now: () => due.getTime() + 1, provider: { info: async sandboxId => {
                assert.equal(sandboxId, held.sandboxId)
                return { state: 'running', endAt: null }
              } }, park: async () => assert.fail('idle observation must not pause'), end: async () => assert.fail('idle observation must not retire'),
            })
            const observed = await readMachine(implementationRunId)
            assert.deepEqual([observed.state, observed.lifecycle.phase, observed.lifecycle.reason], ['running', 'active', 'unclaimed_idle'])
            return observed
          }
          try {
            await assert.rejects(retry(), /Retained task machine unavailable/)
            assert.ok(usedBeforeFinish, 'the native worker used its credential before the fixture lost registration acknowledgement')
          } finally { partial.mock.restore() }
          await observeRunning()
          const incomplete = await workerEvidence()
          assert.deepEqual([incomplete.used, incomplete.completed], [1, 0], 'provider running plus a used token is not final registration')
          const repaired = mock.method(threadMachineProvider, 'connect', async (...args: Parameters<typeof realConnect>) => realConnect(...args))
          try {
            assert.equal(await retry(), true, 'the same adopted VM can repair incomplete registration')
            assert.equal(repaired.mock.callCount(), 1)
          } finally { repaired.mock.restore() }
          const healthy = await observeRunning(), registered = await workerEvidence()
          assert.deepEqual([registered.issued, registered.used, registered.completed], [incomplete.issued + 1, 1, 1])
          const noReconnect = mock.method(threadMachineProvider, 'connect', async () => assert.fail('registered target must not connect again'))
          try {
            assert.equal(await retry(), true, 'mutable active annotation does not erase committed registration')
            const unchanged = await readMachine(implementationRunId)
            assert.deepEqual([unchanged.epoch, unchanged.workerLeaseId, unchanged.workerLeaseUntil], [healthy.epoch, null, null])
            assert.deepEqual(await workerEvidence(), registered, 'confirmed replay did not rotate credentials')
            assert.equal(noReconnect.mock.callCount(), 0)
          } finally { noReconnect.mock.restore() }
        } else {
          assert.equal(await retry(), true, 'the original bound workflow starts or replays the same VM')
          assert.equal(await retry(), true, 'a committed registration can replay without a second allocation')
        }
      } finally {
        const allocations = noNewMachine.mock.callCount()
        noNewMachine.mock.restore()
        assert.equal(allocations, 0)
      }
      const implementation = await specState(who)
      assert.equal(implementation.task.id, ready.task.id)
      assert.equal(implementation.task.sourceEventId, ready.task.sourceEventId)
      assert.deepEqual([implementation.task.stage, implementation.task.status, implementation.counts.approvals, implementation.counts.executions, implementation.counts.runs], ['execute', 'running', 1, 1, sibling ? 3 : 2])
      if (sibling) {
        const marked = await readMachine(sibling)
        assert.deepEqual([marked.state, marked.sandboxId, marked.lifecycle.handoffRunId, marked.lastActiveAt],
          ['running', `fixture-sibling-${sibling}`, implementationRunId, siblingActivity], 'the stock allocator marks the eligible Fork but does not rerank it')
      }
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
      const tokens = (await pool.query('SELECT id,"revokedAt" FROM device_tokens WHERE "boundDeviceId"=$1', [plannerMachine.deviceId])).rows
      assert.ok(tokens.find(token => token.id === plannerMachine.tokenId)?.revokedAt, 'the planner worker credential is revoked')
      const activeTokens = tokens.filter(token => token.revokedAt === null)
      assert.equal(activeTokens.length, 1)
      assert.notEqual(activeTokens[0].id, plannerMachine.tokenId, 'the executor receives a new worker credential')
      assert.equal(implementation.run.machineState, 'running')
      if (entry === 'desktop') {
        assert.equal(implementation.counts.publications, 0)
        assert.equal(implementation.run.agentDefinition.repositoryAdmission, undefined)
      } else {
        assert.equal(implementation.run.agentDefinition.repositoryAdmission?.authority, 'owner_credential')
        assert.equal(implementation.counts.publications, 1)
        const { rows: [publication] } = await pool.query('SELECT "issueId","userId",identifier,branch FROM run_publications WHERE "runId"=$1', [implementation.run.id])
        assert.deepEqual(publication, { issueId: who.issueId, userId: who.id, identifier: taskIdentity.issuedIdentifier,
          branch: `mikka/${taskIdentity.issuedIdentifier.toLowerCase()}` })
        assert.equal(implementation.run.agentDefinition.repositoryAdmission.targetBranch, publication.branch)
      }
      assert.equal((await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [who.issueId])).rows[0].issuedIdentifier, taskIdentity.issuedIdentifier,
        'planning, human approval and execution preserve the issued Task identifier')
      assert.match(implementation.run.prompt, /Factory implementation owns validation/)
      assert.match(implementation.run.prompt, /APPROVED_SPEC_CONTEXT_1276/, 'the fresh executor receives the actual approved plan content')
      if (entry !== 'desktop') assert.match(implementation.run.prompt, /OWNER_PLAN_CONTEXT_1276/, 'the fresh executor retains the Owner clarification consumed during planning')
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
