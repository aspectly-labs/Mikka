// A task keeps the thread and the Worker that started it. Repeating a dispatch
// cannot stop that Worker or add a message on the owner's behalf.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedIssue, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { cleanGitHubThreadDispatch } from './support/local-run-fixture'
import { seedAllowedModel } from './support/allowed-model'
import { connectGitHub, githubAppStub } from './support/github-app-stub'

// The computer's Codex reported gpt-5, the model the person's ChatGPT account lists (decision 2026-11-02-1400).
const mac = [{ harness: 'codex', installed: true, subscriptionBroker: true, modelSlots: [{ slot: 'gpt-5', model: 'gpt-5', name: 'gpt-5' }] }]
mock.module(new URL('../lib/coordinator/decide.ts', import.meta.url).href, {
  namedExports: { invokeDecision: async () => null },
})

test('dispatch follows the original thread and never picks a replacement', { skip: !dbUrl }, async t => {
  const priorByos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (priorByos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = priorByos })
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const steps = await import('../workflows/coordinator/steps')
  const { readRunChain } = await import('../lib/threads/read')
  const { db, pool: appPool } = await import('../lib/db')
  const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
  const { workspacePool } = await import('../lib/workspace-db')
  const { chatBotId } = await import('../lib/coordinator/coordinator-bot')
  const { saveWorkerRoute } = await import('../lib/factory/worker-route')
  const { writeTransaction } = await import('../lib/operations/write-transaction')
  const users: string[] = []
  // Push is what the person granted on GitHub: the synthetic App is installed on octo/repo with contents: write.
  const github = githubAppStub()
  github.install('octo/repo', { contents: 'write', pull_requests: 'write' })
  let githubAccount = 9_400_000
  t.after(async () => {
    github.restore()
    await pool.query('DELETE FROM run_messages WHERE "userId" = ANY($1)', [users])
    await cleanGitHubThreadDispatch(pool, users)
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const person = async () => {
    const id = await seedUser(pool, 'one-thread')
    users.push(id)
    // Their own GitHub account, which may write to octo/repo.
    const githubAccountId = String(++githubAccount)
    await pool.query(`INSERT INTO account (id,"accountId","providerId","userId","createdAt","updatedAt") VALUES ($1,$2,'github',$3,now(),now())`, [randomUUID(), githubAccountId, id])
    github.allowWriter('octo/repo', githubAccountId)
    // Connected in 插件 › GitHub, with the App on the repositories these tasks name: dispatch checks the live list.
    await connectGitHub(github, id, githubAccountId, ['octo/repo', 'octo/web'])
    await pool.query('INSERT INTO repository_settings ("userId","remoteKey",push) VALUES ($1,$2,$3)', [id, normalizeRepository('octo/repo').key, JSON.stringify({ approved: true, remote: 'origin', approvedByUserId: id, approvedAt: new Date().toISOString() })])
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    // A connected ChatGPT subscription whose account lists gpt-5: 优先使用的模型 is that model by default, 运行位置 本地.
    const connection = randomUUID()
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota) VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'synthetic-subject',$6,$7)`,
      [connection, id, ws.id, `synthetic-${connection}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models: ['gpt-5'] }), JSON.stringify({ vendor: 'codex', source: 'official', status: 'ok', plan: 'Pro', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: null }] })])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), id, ws.id, connection])
    const issueId = await seedIssue(pool, id, ws.id)
    // A numbered task gets a publication branch; each person's own number keeps the branches apart.
    await pool.query(`UPDATE issues SET content=$2::jsonb WHERE id=$1`, [issueId, JSON.stringify({ type: 'doc', attrs: { mikka: { number: 1000 + users.length } } })])
    const deviceId = await computer(id, 'MacBook')
    const botId = await chatBotId(id, null, ws.id)
    const scope = { ownerId: id, workspaceId: ws.id }
    const assign = async (target: string, agentId?: string, connectionId = connection) => {
      const agent = agentId ?? (await pool.query('SELECT id FROM agents WHERE "deviceId"=$1 AND "userId"=$2', [target, id])).rows[0]?.id
      return writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'implementer', {
        place: 'device', deviceId: target, agentId: agent, harness: 'codex', model: 'gpt-5',
        source: { kind: 'subscription', connectionId }, effort: null, provider: null,
      }))
    }
    await assign(deviceId)
    return { id, issueId, botId, deviceId, workspaceId: ws.id, assign, connection }
  }
  /** One of the person's computers; `takesPart: false` is 参与调度 off. */
  /** `old`: its Mikka cannot take a subscription run (no subscriptionBroker). */
  async function computer(userId: string, name: string, state: { online?: boolean; takesPart?: boolean; removed?: boolean; reports?: string; agent?: 'codex' | 'claude_code'; old?: boolean } = {}) {
    const deviceId = randomUUID()
    const agent = state.agent ?? 'codex'
    const harnesses = state.old ? [{ harness: agent, installed: true }] : state.reports || agent !== 'codex' ? [{ harness: agent, installed: true, subscriptionBroker: true, modelSlots: [{ slot: state.reports ?? 'gpt-5', model: state.reports ?? 'gpt-5', name: state.reports ?? 'gpt-5' }] }] : mac
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType",enabled,"lastSeenAt",harnesses,"removedAt","sessionOpenedAt") VALUES ($1,$2,$3,'local','laptop',$4,$5,$6,$7,CASE WHEN $8::boolean THEN $5::timestamptz END)`,
      [deviceId, userId, name, state.takesPart ?? true, state.online === false ? new Date(Date.now() - 3_600_000) : new Date(), JSON.stringify(harnesses), state.removed ? new Date() : null, state.online !== false])
    const { ensureDeviceAgents } = await import('../lib/device-agents')
    const { harnessInfoSchema } = await import('@mikka/protocol/harness')
    await ensureDeviceAgents(pool, userId, deviceId, harnesses.map(info => harnessInfoSchema.parse({ ...info,version: '1.0-test' })))
    return deviceId
  }
  type Dispatched = { runId: string; thread: string; threadId: string; status?: string; continuesRunId?: string; error?: string; placement?: unknown; card?: { title: string; description?: string } }
  const dispatch = async (who: { id: string; issueId: string; botId: string }, extra: { needsSpec?: boolean; requestKey?: string; note?: string; readOnly?: boolean; sourceEventId?: string } = {}) => {
    // This fixture represents a connected subscription with a reporting meter.
    // Refresh its observation before each dispatch, including follow-ups in
    // the same case; the real admission still rejects a stale provider read.
    await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{observedAt}',to_jsonb(clock_timestamp()::text))
      WHERE "ownerId"=$1`, [who.id])
    const result = await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}`, ...extra }, undefined, who.botId) as unknown as Dispatched
    if (result.runId) {
      const { rows: [binding] } = await pool.query(
        `SELECT t.id FROM agent_runs r JOIN threads t ON t.id=r.thread_id
          AND t.owner_id=r."userId" AND t.workspace_id=r."workspaceId"
         WHERE r.id=$1 AND r."userId"=$2 AND r."issueId"=$3`, [result.runId, who.id, who.issueId])
      assert.ok(binding, 'a new dispatch persists an owned thread')
      assert.equal(result.threadId, binding.id)
      assert.notEqual(result.threadId, result.runId)
    }
    return result
  }
  const runs = async (userId: string) => (await pool.query('SELECT id,status,"continuesRunId","threadReplacedBy" FROM agent_runs WHERE "userId"=$1 ORDER BY "createdAt"', [userId])).rows
  const said = async (who: { id: string; botId: string }, text: string,
    options: { profileId?: string; threadRunSettings?: { model: { id: string } } } = {}) =>
    (await recordPersonalSubmission(db, who.id, text, { botId: who.botId, submissionId: randomUUID(), ...options })).eventId

  for (const mode of ['assigned', 'explicit', 'builtin', 'mcp', 'device']) await t.test(`plan and approval bind independent Workers (${mode})`, async () => {
    const who = await person()
    const { id: ownerId, workspaceId, botId } = who
    const scope = { ownerId, workspaceId }
    const { createWorkspaceWorker } = await import('../lib/factory/worker-service')
    const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
    const { authorizeBlueprintWorker } = await import('../lib/factory/blueprint-authority')
    const { lockQueuedWorker } = await import('../lib/tenant-data/blueprint-grants')
    const { assertLockedRunProfileClaim } = await import('../lib/factory/profile-admission')
    const { threadActionSession, inRequest } = await import('./support/thread-action-request')
    const { GET } = await import('../app/api/factory/blueprints/route')
    const flow = await import('../app/api/factory/tasks/[taskId]/flow/route')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const store = new AgentProfileStore(pool)
    const plannerDevice = await computer(ownerId, 'Planning desk')
    const plannerAccount = (await seedAllowedModel(pool, ownerId, { workspaceId })).connectionId
    const routing = async (deviceId: string, connectionId: string) => ({
      place: 'device' as const, deviceId, harness: 'codex' as const, model: 'gpt-5', effort: null, provider: null,
      agentId: (await pool.query('SELECT id FROM agents WHERE "userId"=$1 AND "deviceId"=$2', [ownerId, deviceId])).rows[0].id,
      source: { kind: 'subscription' as const, connectionId },
    })
    const planner = await routing(plannerDevice, plannerAccount)
    const implementer = await routing(who.deviceId, who.connection)
    const create = (name: string, capabilityRole: 'analyst' | 'implementer') => createWorkspaceWorker(store, scope, {
      name, capabilityRole, instructions: 'Instructions for ' + name,
      routing: capabilityRole === 'analyst' ? planner : implementer,
    })
    const first = await create('First planner', 'analyst')
    const second = await create('Second planner', 'analyst')
    const delivery = await create('Selected implementer', 'implementer')
    const other = await create('Another implementer', 'implementer')
    const defaults = (plan: string | null, execute: string | null) => pool.query(
      'UPDATE bots SET "defaultPlannerId"=$2,"defaultProfileId"=$3 WHERE id=$1 AND "ownerId"=$4', [botId, plan, execute, ownerId])
    await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', planner))
    if (mode === 'assigned') await defaults(second.id, delivery.id)
    if (mode === 'explicit') await defaults(second.id, other.id)
    const request = { requestKey: 'dispatch:' + randomUUID(), needsSpec: true,
      ...(mode === 'explicit' && { sourceEventId: await said(who, 'Plan this change.', { profileId: delivery.id }) }) }
    const dispatchBoundPlan = async () => {
      const { dispatchRun } = await import('../lib/mcp/actions')
      const { withMcpWorkspace } = await import('../lib/mcp/workspace')
      const auth = { token: 'fixture', clientId: 'mcp', scopes: [], extra: { userId: ownerId, workspaceId } }
      const { issueId } = who
      const send = (agentId: string) => withMcpWorkspace(auth, workspaceId, id =>
        dispatchRun(id, { issueId, agentId, repo: 'octo/repo', requestKey: randomUUID() }))
      if (mode === 'device') await defaults(second.id, delivery.id)
      else await defaults(first.id, other.id)
      const sourceEventId = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
        VALUES($1,$2,$3,$4,'user_message',$5,$6,now())`, [sourceEventId, ownerId, botId, issueId, sourceEventId,
        { text: 'Plan this change.', ...(mode === 'mcp' && { plannerId: second.id, profileId: delivery.id }) }])
      const { task } = await factoryRuntimeForBot(botId).store.route(ownerId, {
        issueId, sourceEventId, eventId: randomUUID(), needsSpec: true, rationale: 'Plan first.',
      })
      if (mode === 'device') {
        const { factoryBinding } = await import('../lib/factory/dispatch')
        const { ensureDeviceRepository } = await import('../lib/device-repositories')
        const repo = await ensureDeviceRepository(ownerId, plannerDevice, 'octo/repo')
        const launch = (note?: string) => steps.dispatchFactoryTask(ownerId, {
          binding: factoryBinding(task), deviceRepoId: repo.id, note,
        }, undefined, botId)
        const result = await launch()
        assert.ok('runId' in result && result.runId, JSON.stringify(result))
        assert.partialDeepStrictEqual(await launch(), { runId: result.runId, replayed: true })
        assert.partialDeepStrictEqual(await launch('Different request'), { error: 'factoryReplayMismatch' })
        const { rows: [run] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [result.runId])
        return { runId: result.runId, threadId: run.thread_id }
      }
      assert.deepEqual(await send(implementer.agentId), { error: 'agentProfilePinConflict' })
      assert.equal((await runs(ownerId)).length, 0)
      const suggested = randomUUID()
      await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','another')`,
        [suggested, ownerId, plannerDevice])
      const started = await send(suggested)
      assert.ok('runId' in started && started.runId && 'threadId' in started, JSON.stringify(started))
      return started
    }
    const bound = mode === 'mcp' || mode === 'device'
    const plan = bound ? await dispatchBoundPlan() : await dispatch(who, request)
    assert.ok(plan.runId, JSON.stringify(plan))
    const claim = (runId: string, stage: 'spec' | 'execute', workerId: string, route: typeof planner) =>
      writeTransaction(pool, async tx => {
        const input = { userId: ownerId, workspaceId, runId, deviceId: route.deviceId }
        const grant = await authorizeBlueprintWorker(tx, input)
        assert.ok(grant)
        assert.deepEqual([grant.stage, grant.workerId], [stage, workerId])
        const run = await lockQueuedWorker(tx, input)
        assert.equal(run.threadId, plan.threadId)
        assert.equal(run.agentId, route.agentId)
        assert.deepEqual(run.agentDefinition?.agentProfile?.targetEntry.source, route.source)
        await assertLockedRunProfileClaim(tx, run, grant)
        return grant.taskId
      })
    const taskId = await claim(plan.runId, 'spec', mode === 'builtin' ? 'planner' : second.id, planner)
    const session = await threadActionSession(ownerId, workspaceId)
    const blueprint = async () => {
      const req = new Request(new URL('/api/factory/blueprints?workspaceId=' + workspaceId + '&botId=' + botId, session.headers.origin), { headers: session.headers })
      const result = await inRequest(req, () => GET(req))
      assert.equal(result.status, 200)
      return result.json() as Promise<Awaited<ReturnType<typeof import('../lib/factory/blueprint-http').readWorkspaceBlueprints>>>
    }
    const active = await blueprint()
    assert.equal(active.recentRuns.find(item => item.id === taskId)?.workerId, mode === 'builtin' ? 'planner' : second.id)
    if (mode === 'builtin') assert.deepEqual(active.workerAssignments, { spec: 'planner', implement: 'implementer', review: 'reviewer' })
    await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now() WHERE id=$1`, [plan.runId, randomUUID()])
    await persistRunCompletion(ownerId, plan.runId, { stopReason: 'submitted', report: {
      summary: 'Implement the signed-out case, then verify it in the login flow.', filesChanged: [],
      verify: { status: 'not_run' }, openQuestions: [], nextStep: null,
    } })
    await factoryRuntimeForBot(botId).reconcile.run(ownerId, plan.runId)
    const { rows: [task] } = await pool.query('SELECT stage,status,revision FROM factory_tasks WHERE id=$1', [taskId])
    assert.deepEqual([task.stage, task.status], ['spec', 'passed'])
    await defaults(first.id, other.id)
    assert.deepEqual((await blueprint()).workerAssignments, { spec: first.id, implement: other.id, review: 'reviewer' })
    if (!bound) {
      assert.equal((await dispatch(who, request)).runId, plan.runId)
      assert.equal((await dispatch(who, { ...request, note: 'Different request' })).error, 'factoryReplayMismatch')
      assert.equal((await dispatch(who, { ...request, needsSpec: false })).error, 'factoryReplayMismatch')
    }
    assert.equal((await runs(ownerId)).length, 1)
    const decision = async (body?: object) => {
      const req = new Request(new URL('/api/factory/tasks/' + taskId + '/flow', session.headers.origin), {
        headers: { ...session.headers, 'content-type': 'application/json' }, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      })
      const response = await inRequest(req, () => (body ? flow.POST : flow.GET)(req, { params: Promise.resolve({ taskId }) }))
      const value = await response.json()
      assert.equal(response.status, 200, JSON.stringify(value))
      return value
    }
    const preview = await decision()
    const approval = { operation: 'approve_spec', input: {
      specificationDigest: preview.specification.digest, binding: { taskId, revision: task.revision }, eventId: randomUUID(),
    } }
    assert.equal((await decision(approval)).replayed, false)
    assert.equal((await decision(approval)).replayed, true)
    const all = await runs(ownerId)
    assert.equal(all.length, 2)
    assert.equal(all[1].continuesRunId, null)
    await claim(all[1].id, 'execute', mode === 'builtin' ? 'implementer' : delivery.id, implementer)
  })

  await t.test('repeated dispatch reports work in progress without manufacturing an owner message', async () => {
    const a = await person()
    const first = await dispatch(a)
    assert.equal(first.thread, 'new', JSON.stringify(first))
    const second = await dispatch(a, { note: 'Also cover the empty input.' })
    assert.deepEqual([second.thread, second.runId, second.threadId, second.status], ['working', first.runId, first.threadId, 'alreadyWorking'])
    assert.equal((await runs(a.id)).length, 1, 'still one run, one thread')
    const messages = (await pool.query('SELECT text FROM run_messages WHERE "runId"=$1', [first.runId])).rows
    assert.deepEqual(messages, [])
    const again = await dispatch(a)
    assert.deepEqual([again.thread, again.runId, again.threadId, again.status], ['working', first.runId, first.threadId, 'alreadyWorking'])
    assert.deepEqual(again.placement, first.placement, 'it says where the thread runs')
    // Two dispatches at once still find one thread.
    const b = await person()
    const both = await Promise.all([dispatch(b, { note: 'one' }), dispatch(b, { note: 'two' })])
    assert.equal((await runs(b.id)).length, 1)
    assert.deepEqual(both.map(r => r.thread).sort(), ['new', 'working'])
  })

  await t.test('after the thread fails, dispatching again is the same thread\'s next run', async () => {
    const a = await person()
    const first = await dispatch(a)
    await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='error',error='tests failed',"finishedAt"=now() WHERE id=$1`, [first.runId])
    const again = await dispatch(a, { note: 'Fix the failing tests.' })
    assert.equal(again.thread, 'continued')
    assert.notEqual(again.runId, first.runId)
    assert.equal(again.threadId, first.threadId, 'the thread id does not change')
    assert.equal(again.continuesRunId, first.runId)
    const [, next] = await runs(a.id)
    assert.equal(next.continuesRunId, first.runId)
    const chain = await readRunChain(appPool, a.id, again.runId)
    assert.deepEqual([chain?.rootRunId, chain?.latestRunId, chain?.attempts.length], [first.runId, again.runId, 2])
    const { readFactoryInput } = await import('../lib/factory/worker-input')
    const { rows: [attempt] } = await pool.query(`SELECT a."taskId", r."agentDefinition"->>'inputDigest' AS digest
      FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id WHERE r.id=$1`, [again.runId])
    const input = await readFactoryInput(pool, attempt.taskId, attempt.digest)
    assert.equal(input?.prompt, 'Fix the failing tests.')
    assert.ok(input.inputContext.some(block => block.kind === 'evidence' && block.text.includes('failed (error)')))
    // A stopped thread continues the same way.
    await pool.query(`UPDATE agent_runs SET status='stopped',"finishedAt"=now() WHERE id=$1`, [again.runId])
    const third = await dispatch(a)
    assert.deepEqual([third.thread, third.threadId, third.continuesRunId], ['continued', first.threadId, again.runId])

    // A read-only request that continues a writable thread runs read-only.
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [third.runId])
    const look = await dispatch(a, { readOnly: true, note: 'Only look.' })
    assert.deepEqual([look.thread, look.threadId], ['continued', first.threadId])
    const definition = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [look.runId])).rows[0].agentDefinition
    assert.equal(definition.readOnly, true)
    // A read-only thread stays read-only when it continues, even when the request does not say so.
    const b = await person()
    const looking = await dispatch(b, { readOnly: true })
    assert.equal(looking.thread, 'new')
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [looking.runId])
    const more = await dispatch(b, { note: 'Look further.' })
    assert.deepEqual([more.thread, more.threadId], ['continued', looking.threadId])
    assert.equal((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [more.runId])).rows[0].agentDefinition.readOnly, true)
  })

  await t.test('a fresh dispatch command cannot replace an active owner request', async () => {
    const a = await person()
    const first = await dispatch(a)
    const state = async () => (await pool.query(`SELECT t."sourceEventId",t.revision,t."attemptId",r.id,r.status,r.thread_id,r."stopRequestedAt",r.brief,
      (SELECT count(*)::int FROM run_messages m WHERE m."runId"=r.id) AS messages
      FROM factory_tasks t JOIN factory_attempts f ON f.id=t."attemptId" JOIN agent_runs r ON r.id=f."runId"
      WHERE t."userId"=$1`, [a.id])).rows
    const before = await state()
    assert.equal(before[0].id, first.runId)
    const sourceEventId = await said(a, 'Start over in a new thread.')
    const request = { sourceEventId, requestKey: randomUUID(), note: 'Start again.' }
    for (const result of await Promise.all([dispatch(a, request), dispatch(a, request)]))
      assert.partialDeepStrictEqual(result, { thread: 'working', runId: first.runId, threadId: first.threadId, status: 'alreadyWorking' })
    assert.deepEqual(await state(), before)
    assert.equal((await runs(a.id)).length, 1)
  })

  await t.test('the configured Worker determines placement across multiple devices', async () => {
    const a = await person()
    const studio = await computer(a.id, 'Mac Studio')
    await a.assign(studio)
    const pinned = await dispatch(a)
    assert.equal(pinned.thread, 'new', JSON.stringify(pinned))
    assert.deepEqual(pinned.placement, { kind: 'device', deviceId: studio, name: 'Mac Studio' })
    const frozen = (await pool.query(`SELECT "deviceId","agentDefinition"->>'pinnedDeviceId' AS pinned,
        "agentDefinition"->>'harness' AS harness,"agentDefinition"->>'model' AS model FROM agent_runs WHERE id=$1`, [pinned.runId])).rows[0]
    assert.deepEqual(frozen, { deviceId: studio, pinned: studio, harness: 'codex', model: 'gpt-5' })
    const b = await person()
    const refused = { code: 'agentHarnessMissing' }
    await assert.rejects(b.assign(await computer(b.id, 'Offline', { online: false })), refused)
    await assert.rejects(b.assign(await computer(b.id, 'Claude box', { agent: 'claude_code' })), refused)
    await assert.rejects(b.assign(await computer(b.id, 'Stale', { old: true })), refused)
    await assert.rejects(b.assign(await computer(b.id, 'Disabled', { takesPart: false })), refused)
    await assert.rejects(b.assign(await computer(b.id, 'Removed', { removed: true })), refused)
    const foreignAgent = (await pool.query('SELECT id FROM agents WHERE "deviceId"=$1', [studio])).rows[0].id
    await assert.rejects(b.assign(studio, foreignAgent), refused)
    await assert.rejects(b.assign(b.deviceId, undefined, a.connection), { code: 'agentProfileModelUnavailable' })
    assert.equal((await runs(b.id)).length, 0)
    assert.deepEqual((await dispatch(b)).placement, { kind: 'device', deviceId: b.deviceId, name: 'MacBook' })
  })

  for (const changed of ['device', 'agent', 'account', 'worker']) await t.test(`a different ${changed} is used only by a separately assigned task`, async () => {
    const a = await person()
    const first = await dispatch(a)
    const { rows: [prior] } = await pool.query(`UPDATE agent_runs SET status='running',"startedAt"=now(),
      "sessionId"=$2,"worktreePath"='/fixture/old' WHERE id=$1 RETURNING "agentId", "sessionId"`, [first.runId, randomUUID()])
    let deviceId = a.deviceId
    let agentId = prior.agentId
    let connectionId = a.connection
    let profileId: string | undefined
    if (changed === 'device') {
      deviceId = await computer(a.id, 'Mac Studio')
      agentId = (await pool.query('SELECT id FROM agents WHERE "deviceId"=$1', [deviceId])).rows[0].id
    } else if (changed === 'agent') {
      agentId = randomUUID()
      await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','other')`, [agentId, a.id, deviceId])
    } else if (changed === 'account') {
      connectionId = (await seedAllowedModel(pool, a.id, { workspaceId: a.workspaceId })).connectionId
    }
    if (changed === 'worker') {
      const { createWorkspaceWorker } = await import('../lib/factory/worker-service')
      const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
      const worker = await createWorkspaceWorker(new AgentProfileStore(pool), { ownerId: a.id, workspaceId: a.workspaceId }, {
        name: 'Other implementer', instructions: 'Write a short example.',
        routing: { place: 'device', deviceId, agentId, harness: 'codex', model: 'gpt-5',
          source: { kind: 'subscription', connectionId }, effort: null, provider: null },
      })
      profileId = worker.id
    } else await a.assign(deviceId, agentId, connectionId)
    const repeated = await dispatch(a, { sourceEventId: await said(a, '在新会话重新开始') })
    assert.partialDeepStrictEqual(repeated, { thread: 'working', runId: first.runId, threadId: first.threadId })
    assert.deepEqual((await pool.query('SELECT id,status,"stopRequestedAt","threadReplacedBy" FROM agent_runs WHERE "userId"=$1', [a.id])).rows,
      [{ id: first.runId, status: 'running', stopRequestedAt: null, threadReplacedBy: null }])
    assert.deepEqual(await steps.stopRun(a.id, { runId: first.runId }, undefined, a.botId), { stopRequested: true })
    // Simulate the device acknowledging the request. Its process is still
    // running until that acknowledgement, including when a Worker changed.
    const ack = await pool.query(`UPDATE agent_runs SET status='stopped',"finishedAt"=now()
      WHERE id=$1 AND status='running' AND "stopRequestedAt" IS NOT NULL`, [first.runId])
    assert.equal(ack.rowCount, 1)
    if (changed === 'device') assert.equal((await pool.query('SELECT id FROM device_repos WHERE "deviceId"=$1', [deviceId])).rowCount, 0)
    const issueId = await seedIssue(pool, a.id, a.workspaceId)
    const fresh = { ...a, issueId }
    const request = { requestKey: randomUUID(), sourceEventId: await said(a, '另派一项新任务', { profileId }), note: 'Check the build.' }
    const started = await dispatch(fresh, request)
    assert.equal(started.thread, 'new', JSON.stringify(started))
    assert.notEqual(started.threadId, first.threadId)
    const { rows: [binding] } = await pool.query(`SELECT "agentId","deviceId","continuesRunId","retryOf","parentRunId",
      "sessionId","worktreePath","agentDefinition"#>>'{modelDispatch,entry,source,connectionId}' AS connection,
      "agentDefinition"#>>'{agentProfile,profileId}' AS profile FROM agent_runs WHERE id=$1`, [started.runId])
    assert.partialDeepStrictEqual(binding, { agentId, deviceId, continuesRunId: null, retryOf: null, parentRunId: null, connection: connectionId })
    assert.notEqual(binding.sessionId, prior.sessionId)
    assert.notEqual(binding.worktreePath, '/fixture/old')
    if (profileId) assert.equal(binding.profile, profileId)
    assert.partialDeepStrictEqual(await dispatch(fresh, request), { thread: 'existing', runId: started.runId })
    assert.equal((await dispatch(fresh, { ...request, note: 'A different request' })).error, 'factoryReplayMismatch')
    assert.equal((await dispatch(fresh, { ...request, sourceEventId: await said(a, 'Unrelated request') })).error, 'factoryReplayMismatch')
    assert.equal((await runs(a.id)).length, 2)
  })
  await t.test('a repository mentioned in a message cannot replace an active task', async () => {
    const a = await person(), first = await dispatch(a)
    const result = await steps.dispatchRun(a.id, { issueId: a.issueId, repo: 'octo/web',
      requestKey: randomUUID(), sourceEventId: await said(a, 'Use octo/web') }, undefined, a.botId)
    assert.partialDeepStrictEqual(result, { error: 'threadProfileMismatch' })
    assert.deepEqual(await runs(a.id), [{ id: first.runId, status: 'queued', continuesRunId: null, threadReplacedBy: null }])
  })

  await t.test('a thread\'s next run never changes its repository, even when it cannot run where the thread ran', async () => {
    // Production (2026-11-03): the thread's own place could not take its next run, the fallback placed it by the
    // rules with the repository the model passed, and the thread silently moved to another repository.
    const a = await person()
    const first = await dispatch(a)
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [first.runId])
    // Another ready device cannot take over the original task.
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [a.deviceId])
    await computer(a.id, 'Mac Studio')
    const next = await steps.dispatchRun(a.id, { issueId: a.issueId, repo: 'octo/web', readOnly: true, note: 'Look again.', requestKey: `dispatch:${randomUUID()}`, sourceEventId: await said(a, 'Look again please') }, undefined, a.botId) as unknown as Dispatched
    const rows = (await pool.query('SELECT r.id,r."continuesRunId",d."remoteUrl" FROM agent_runs r LEFT JOIN device_repos d ON d.id=r."deviceRepoId" WHERE r."userId"=$1 ORDER BY r."createdAt"', [a.id])).rows
    assert.equal(next.error, 'threadProfileMismatch', JSON.stringify(next))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, first.runId)
    assert.match(rows[0].remoteUrl, /octo\/repo/, 'the thread keeps its repository')
  })
  await t.test('the tool cannot move a failed device run to cloud or another computer', async () => {
    const a = await person()
    const first = await dispatch(a)
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [first.runId])
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [a.deviceId])
    await computer(a.id, 'Mac Studio')
    const before = (await runs(a.id)).length
    const next = await dispatch(a, { note: 'Run it in the cloud.', sourceEventId: await said(a, '放到云端再跑一次') })
    assert.equal(next.error, 'machineUnavailable', JSON.stringify(next))
    assert.equal((await runs(a.id)).length, before, 'nothing ran on another computer')
  })
  await t.test('no authorized list, no dispatch: not connected, authorization expired, GitHub down (after one retry)', async () => {
    type Refused = { error?: string; runId?: string; repository?: string }
    const attempt = async (who: { id: string; issueId: string; botId: string }) => await steps.dispatchRun(who.id, { issueId: who.issueId, repo: 'octo/repo', requestKey: `dispatch:${randomUUID()}` }, undefined, who.botId) as unknown as Refused
    const token = (userId: string) => `synthetic-user-token-${userId}`
    const runCount = async (userId: string) => (await runs(userId)).length

    const notConnected = await person()
    await pool.query('DELETE FROM github_connections WHERE "userId"=$1', [notConnected.id])
    await pool.query(`DELETE FROM account WHERE "userId"=$1 AND "providerId"='github'`, [notConnected.id])
    assert.deepEqual([(await attempt(notConnected)).error, await runCount(notConnected.id)], ['githubNotConnected', 0])

    const revoked = await person()
    github.fail(token(revoked.id), 401)
    assert.deepEqual([(await attempt(revoked)).error, await runCount(revoked.id)], ['githubReconnectRequired', 0])

    const down = await person()
    const before = github.calls.filter(call => call === 'GET /user').length
    github.fail(token(down.id), 502)
    const refused = await attempt(down)
    assert.deepEqual([refused.error, refused.repository, await runCount(down.id)], ['githubUnavailable', 'octo/repo', 0])
    assert.equal(github.calls.filter(call => call === 'GET /user').length - before, 2, 'asked once more, then told')

    // A rate limit that clears on the retry dispatches as usual.
    const limited = await person()
    github.fail(token(limited.id), 403, 1)
    const queued = await attempt(limited)
    assert.equal(queued.error, undefined, JSON.stringify(queued))
    assert.equal(await runCount(limited.id), 1)

    // An authorized list without the repository: refused, nothing queued.
    const elsewhere = await person()
    const notListed = await steps.dispatchRun(elsewhere.id, { issueId: elsewhere.issueId, repo: 'someone/private-app', requestKey: `dispatch:${randomUUID()}` }, undefined, elsewhere.botId) as unknown as Refused
    assert.deepEqual([notListed.error, await runCount(elsewhere.id)], ['repositoryNotFound', 0])
  })

  await t.test('a local continuation refuses a model available only on another device and a detached Agent', async () => {
    const who = await person()
    const first = await dispatch(who, { readOnly: true })
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { emptyRunReport } = await import('@mikka/protocol/run')
    const { rows: [run] } = await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])
    assert.ok(await persistRunCompletion(who.id, first.runId, { stopReason: 'submitted', report: emptyRunReport('Read-only check complete.') }, who.deviceId))
    await computer(who.id, 'Other laptop')
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [who.id])
    const before = await runs(who.id)
    const refused = async (model: string, error = 'threadModelUnavailable') => {
      const sourceEventId = await said(who, 'Continue with this model.', { threadRunSettings: { model: { id: model } } })
      const result = await dispatch(who, { sourceEventId })
      assert.partialDeepStrictEqual(result, { error, issueId: who.issueId })
      if (error === 'threadModelUnavailable') assert.partialDeepStrictEqual(result, { threadRunId: first.runId })
      assert.deepEqual(await runs(who.id), before)
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [first.runId])).rows[0].agentDefinition, run.agentDefinition)
    }
    await refused('vendor/removed-model')
    await pool.query(`UPDATE devices SET harnesses='[{"harness":"codex","installed":true}]' WHERE id=$1`, [who.deviceId])
    await refused('gpt-5')
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [who.deviceId, JSON.stringify(mac)])
    const { ensureDeviceAgents } = await import('../lib/device-agents')
    await ensureDeviceAgents(pool, who.id, who.deviceId, [], { reported: true })
    await refused('gpt-5', 'machineUnavailable')
  })

  await t.test('registering another computer with Codex after disconnecting the first creates a different executor', async () => {
    const a = await person()
    const first = await dispatch(a)
    const { readTaskThreadRun } = await import('../lib/thread-dispatch')
    const { queueTaskRun } = await import('../lib/factory/queue-local')
    const previous = await readTaskThreadRun(pool, a.id, first.runId)
    assert.ok(previous?.runModel)
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [first.runId])
    await pool.query('UPDATE devices SET "sessionClosedAt"=now(), "lastSeenAt"=now()-interval \'1 hour\' WHERE id=$1', [a.deviceId])
    const other = await computer(a.id, 'Another computer')
    const agents = await pool.query('SELECT id,"deviceId" FROM agents WHERE "userId"=$1 AND harness=\'codex\'', [a.id])
    const second = agents.rows.find(row => row.deviceId === other)?.id
    assert.ok(second)
    assert.notEqual(previous.agentId, second)
    assert.equal(agents.rows.find(row => row.id === previous.agentId)?.deviceId, a.deviceId)
    await assert.rejects(queueTaskRun(a.id, { ...previous.runModel, agentId: second, issueId: a.issueId,
      repo: 'octo/repo', threadRunId: first.runId, requestKey: randomUUID() }, a.botId, undefined,
      await said(a, 'Try again.'), { origin: 'web' }), { code: 'threadCannotContinue' })
    assert.equal((await runs(a.id)).length, 1)
    assert.equal((await pool.query('SELECT id FROM device_repos WHERE "deviceId"=$1', [other])).rowCount, 0)
  })

  const model = async (runId: string) => (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition
  await t.test('a local thread keeps its configured model', async () => {
    const a = await person()
    const agentId = (await pool.query('SELECT id FROM agents WHERE "deviceId"=$1', [a.deviceId])).rows[0].id as string
    const before = (await runs(a.id)).length
    const { queueRun } = await import('../lib/agent-runs')
    for (const model of ['', 'auto', undefined]) await assert.rejects(queueRun(a.id, { issueId: a.issueId, agentId, repo: 'octo/repo', model: model as string }, a.botId), { code: 'runModelMissing' })
    assert.equal((await runs(a.id)).length, before, 'nothing is written for a run without its model')
    const first = await dispatch(a)
    assert.deepEqual([(await model(first.runId)).model, (await model(first.runId)).cliModelSelection], ['gpt-5', 'explicit'])
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [first.runId])
    const next = await dispatch(a, { note: 'Again.' })
    assert.equal(next.thread, 'continued')
    assert.equal(next.continuesRunId, first.runId)
    assert.deepEqual(next.placement, first.placement)
    const original = await model(first.runId)
    assert.ok(original.subscription.bindingId)
    assert.deepEqual((await model(next.runId)).subscription, original.subscription)
    assert.deepEqual([(await model(next.runId)).model, (await model(next.runId)).cliModelSelection], ['gpt-5', 'explicit'], 'the computer thread keeps its model')
    // A thread whose runs were all frozen without one: told, never left to the CLI.
    await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now(),"agentDefinition"="agentDefinition"-'model' WHERE "userId"=$1`, [a.id])
    const count = (await runs(a.id)).length
    const refused = await dispatch(a, { note: 'Again.' })
    assert.equal(refused.error, 'threadModelUnavailable', JSON.stringify(refused))
    assert.equal((await runs(a.id)).length, count)
  })

  await t.test('MCP retries return the original Factory receipt even after the Worker ends and a new run starts', async () => {
    const b = await person()
    const bAgent = (await pool.query('SELECT id FROM agents WHERE "deviceId"=$1', [b.deviceId])).rows[0].id as string
    const { dispatchRun: mcpDispatch } = await import('../lib/mcp/actions')
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const prefix = randomUUID().padEnd(199, 'k')
    const request = { issueId: b.issueId, agentId: bAgent, repo: 'octo/repo', requestKey: prefix + 'a' }
    assert.deepEqual(await mcpDispatch(b.id, request), { error: 'issueNotFound' }, 'an MCP request without an authenticated workspace cannot dispatch')
    const send = (change: { requestKey?: string; note?: string; agentId?: string; repo?: string } = {}) =>
      actAs({ id: b.id, [tokenWorkspace]: b.workspaceId }, () => mcpDispatch(b.id, { ...request, ...change }))
    const viaMcp = await send()
    assert.ok('runId' in viaMcp && viaMcp.runId, JSON.stringify(viaMcp))
    const expected = { thread: 'existing', runId: viaMcp.runId, threadId: viaMcp.threadId }
    assert.deepEqual(await send(), expected)
    for (const change of [{ note: 'A different request.' }, { agentId: randomUUID() }, { repo: 'octo/web' }])
      assert.deepEqual(await send(change), { error: 'factoryReplayMismatch' })
    const initial = await model(viaMcp.runId)
    assert.deepEqual([initial.model, initial.cliModelSelection], ['gpt-5', 'explicit'])
    assert.ok(initial.subscription.bindingId)
    const { startFactoryRun } = await import('./helpers/start-factory-run')
    const { persistRunCompletion } = await import('../lib/run-publications')
    const { emptyRunReport } = await import('@mikka/protocol/run')
    await startFactoryRun(pool, b.id, b.deviceId, viaMcp.runId)
    // An execution error starts the Blueprint's repair step independently of MCP.
    // An ordinary end leaves the thread idle until a new request arrives.
    assert.ok(await persistRunCompletion(b.id, viaMcp.runId, { stopReason: 'turn_ended', report: emptyRunReport('Inspected the checkout.') }, b.deviceId))
    assert.deepEqual((await runs(b.id)).map(row => [row.id, row.status]), [[viaMcp.runId, 'stopped']])
    assert.deepEqual(await send(), expected)
    assert.equal((await runs(b.id)).length, 1)
    const continued = await send({ requestKey: prefix + 'b' })
    assert.ok('runId' in continued && continued.runId, JSON.stringify(continued))
    assert.partialDeepStrictEqual(continued, { thread: 'continued', continuesRunId: viaMcp.runId })
    assert.deepEqual((await model(continued.runId)).subscription, initial.subscription)
    assert.deepEqual(await send(), expected)
    assert.deepEqual(await send({ requestKey: prefix + 'b' }), { ...expected, runId: continued.runId })
    assert.equal((await runs(b.id)).length, 2)
  })
})
