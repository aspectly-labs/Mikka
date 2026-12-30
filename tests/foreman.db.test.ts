import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { sql } from 'drizzle-orm'
import { dbUrl, seedAgent, seedBoundBot, seedUser, seedWorkRun } from './support/workspace-admin-db'
import { seedCoordinator } from './support/coordinator-bot'
import { withActivitySession, activityFixtureSession } from './fixtures/activity-runtime.mjs'

test('Bot Home and isolated work threads share a source-bound, runless Factory intake', { skip: !dbUrl }, async t => {
  const { db, pool } = await import('../lib/db')
  const { acceptEveMessage, commitEveIngress } = await import('../lib/eve/submission')
  const { registerSession } = await import('../lib/eve/scope')
  const { finishEveTurn } = await import('../lib/eve/settlement')
  const { waitForBotAnswer } = await import('../lib/eve/foreman')
  const { admitForemanTurn, settleForemanTurn, foremanFlowSubquery, publicForemanFlow } = await import('../lib/factory/foreman')
  const { readWorkspaceBlueprints } = await import('../lib/factory/blueprint-http')
  const { chatView, chatVersion } = await import('../lib/coordinator/store')
  const { createThread } = await import('../lib/threads/store')
  const ownerId = await seedUser(pool, 'foreman-intake')
  const { botId, workspaceId } = await seedCoordinator(ownerId)
  const scope = { ownerId, workspaceId, botId, surface: 'web' as const }
  const sessionId = 'wrun_' + randomUUID()
  const answer = { stage: 'completed', workStatus: 'done', stages: ['triage', 'handoff', 'completed'], completion: 'answered' }
  const prompt = 'private prompt ' + randomUUID(), response = 'private answer ' + randomUUID()
  const assistant = [{ role: 'assistant', content: [{ type: 'text', text: response }] }]
  const homeFlow = async () => {
    const full = await chatView(ownerId, 200, botId, { versionLimit: 200 })
    const compact = await chatVersion(ownerId, 200, botId)
    assert.deepEqual(full.factoryFlow, compact.factoryFlow)
    assert.equal(full.version, compact.version)
    return compact.factoryFlow
  }
  const admit = async () => {
    const request = new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': randomUUID() } })
    const { eventId } = await acceptEveMessage(scope, prompt, {}, request)
    await commitEveIngress(request)
    const turnId = randomUUID()
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)', [sessionId, turnId, eventId])
    return { eventId, finish: (messages: unknown[], outcome: 'completed' | 'failed' | 'cancelled' = 'completed') =>
      finishEveTurn(scope, { sessionId, turnId, outcome, messages }) }
  }
  const task = async (kind: 'bot_home' | 'work') => (await pool.query(`SELECT t.id,t.status,t."attemptId",t.revision,
    t."threadId", t.stage, t.route, t."candidateId", t."issueId", a."runId", a.output
    FROM factory_tasks t JOIN threads th ON th.id=t."threadId" JOIN factory_attempts a ON a.id=t."attemptId"
    WHERE t."userId"=$1 AND th.kind=$2 AND t."issueId" IS NULL`, [ownerId, kind])).rows[0]
  t.after(async () => {
    await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
  })
  await registerSession(scope, sessionId)
  const first = await admit()
  assert.equal((await task('bot_home')).attemptId, first.eventId)
  assert.deepEqual(await homeFlow(), { stage: 'triage', stages: ['triage'], workStatus: 'working' })
  await waitForBotAnswer(scope, first.eventId)
  assert.equal((await homeFlow())?.needsYou?.kind, 'question')
  await Promise.all([first.finish(assistant), first.finish(assistant)])
  assert.deepEqual(await homeFlow(), answer)
  const answered = await task('bot_home')
  assert.equal(answered.stage, 'approval')
  assert.equal(answered.runId, null)
  assert.equal(answered.issueId, null)
  assert.equal(answered.candidateId, null)
  assert.deepEqual(answered.output.blueprint.transitionIds, ['start', 'start:work', 'triage:0', 'work:2', 'handoff:1'])
  assert.equal((await readWorkspaceBlueprints(pool, { ownerId, workspaceId, botId })).stageCounts.handoff.total, 1)
  assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "userId"=$1', [ownerId])).rowCount, 0)
  const old = await admit(), current = await admit()
  await old.finish(assistant)
  assert.equal((await task('bot_home')).attemptId, current.eventId)
  await current.finish([{ role: 'assistant', content: [{ type: 'reasoning', text: 'private reasoning' }] }])
  assert.equal((await homeFlow())?.needsYou?.kind, 'failed')
  await (await admit()).finish(assistant, 'cancelled')
  assert.equal((await homeFlow())?.stage, 'cancelled')
  const dispatch = (runId: string) => [
    { role: 'assistant', content: [{ type: 'tool-call', toolName: 'dispatch_run', toolCallId: 'dispatch' }, { type: 'text', text: 'Queued' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolName: 'dispatch_run', toolCallId: 'dispatch', output: { type: 'json', value: { runId } } }] },
  ]
  const agentId = await seedAgent(pool, ownerId)
  const otherBot = await seedBoundBot(pool, workspaceId, ownerId)
  const run = (botId: string) => seedWorkRun(pool, { userId: ownerId, botId, workspaceId, agentId, status: 'queued' })
  await (await admit()).finish(dispatch(await run(otherBot)))
  assert.equal((await homeFlow())?.needsYou?.kind, 'failed')
  await (await admit()).finish(dispatch(await run(botId)))
  assert.equal((await homeFlow())?.needsYou?.kind, 'failed', 'an unrelated run on this Bot is not a delegation')
  assert.equal((await task('bot_home')).output.foremanOutcome, 'failed')
  const { recentRuns } = await readWorkspaceBlueprints(pool, { ownerId, workspaceId, botId })
  assert.deepEqual(recentRuns.map(({ stage, workStatus }) => ({ stage, workStatus })), [{ stage: 'triage', workStatus: 'blocked' }])
  const { environmentId } = (await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [botId])).rows[0]
  const work = await createThread(db, { ownerId, workspaceId, botId, environmentId })
  const target = { ownerId, botId, workspaceId, threadId: work.id }
  const eventId = randomUUID()
  const [a, b] = await Promise.all([1, 2].map(() => db.transaction(tx => admitForemanTurn(tx, target, eventId))))
  assert.deepEqual(a, b)
  assert.notEqual(a.taskId, answered.id)
  assert.equal(a.attemptId, eventId)
  const settle = (event: string, kind: 'answer' | 'question') => db.transaction(tx => settleForemanTurn(tx, target, event, kind))
  await settle(eventId, 'question')
  await assert.rejects(settle(eventId, 'answer'), { code: 'factoryStale' })
  const next = randomUUID()
  await db.transaction(tx => admitForemanTurn(tx, target, next))
  await settle(next, 'answer')
  const receipt = await task('work')
  await settle(eventId, 'question')
  assert.deepEqual(await task('work'), receipt)
  const [projected] = await db.select({ flow: foremanFlowSubquery(ownerId, sql`th.id`) }).from(sql`threads th`).where(sql`th.id=${work.id}`)
  assert.deepEqual(publicForemanFlow(projected.flow), answer)
  for (const changed of [{ botId: otherBot }, { workspaceId: randomUUID() }, { ownerId: 'other' }]) {
    await assert.rejects(db.transaction(tx => admitForemanTurn(tx, { ...target, ...changed }, randomUUID())), { code: 'factoryNotFound' })
  }
  await assert.rejects(db.transaction(tx => admitForemanTurn(tx, target, first.eventId)), { code: 'factorySourceMismatch' })
  const ledger = await pool.query(`SELECT t.route,a.output,e.request,e.result FROM factory_tasks t
    JOIN factory_attempts a ON a."taskId"=t.id LEFT JOIN factory_events e ON e."taskId"=t.id WHERE t."userId"=$1`, [ownerId])
  for (const privateText of [prompt, response, 'private reasoning']) assert.ok(!JSON.stringify(ledger.rows).includes(privateText))
})

test('only the current Foreman execution can resume the latest finished native worker', { skip: !dbUrl }, async t => {
  const previous = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (previous === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = previous })
  const { db, pool } = await import('../lib/db')
  const { withDesktopReadSession } = await import('../lib/desktop-rpc/session')
  const { sendIssueThreadReply, replyToThread } = await import('../app/actions/agents')
  const { agentRuns } = await import('../lib/db/schema')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const { eq } = await import('drizzle-orm')
  const { withProjectResourceLease } = await import('../lib/project-resources/store')
  const { writeTransaction } = await import('../lib/operations/write-transaction')
  const { createThread } = await import('../lib/threads/store')
  const { queueStandaloneDevice } = await import('../lib/threads/queue-device')
  const { standaloneRunBound } = await import('../lib/tenant-data/thread-bindings')
  const { admitDirectTurn, syncDirectTurn } = await import('../lib/factory/direct-turn-store')
  const { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn } = await import('../lib/factory/foreman')
  const { seedAllowedModel, cleanAllowedModels } = await import('./support/allowed-model')
  const ownerId = await seedUser(pool, 'worker-handoff')
  const { workspaceId, botId } = await seedCoordinator(ownerId)
  const { environmentId } = (await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [botId])).rows[0]
  const { id: threadId } = await createThread(db, { workspaceId, ownerId, botId, environmentId })
  const deviceId = randomUUID(), agentId = randomUUID()
  const scope = { ownerId, workspaceId, botId, threadId }
  t.after(async () => {
    await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [ownerId])
    await cleanAllowedModels(pool, [ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
  })
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"deviceType") VALUES ($1,$2,'Fixture','local','laptop')`, [deviceId, ownerId])
  await pool.query(`INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,'codex','Fixture')`, [agentId, ownerId, deviceId])
  await seedAllowedModel(pool, ownerId, { workspaceId, deviceIds: [deviceId] })
  const admit = (event: string) => writeTransaction(pool, client => admitForemanTurn(client, scope, event))
  const records = async () => (await pool.query(`SELECT a.id,a.position,a.status,a.stage,a."runId",a.output,a."finishedAt",a."taskId"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."threadId"=$1 ORDER BY a.position`, [threadId])).rows
  const source = async (id: string) => (await db.select().from(agentRuns).where(eq(agentRuns.id, id)))[0]
  const finish = async (id: string, factoryOutcome: 'deliverable' | 'answer' = 'deliverable') => writeTransaction(pool, async client => {
    await client.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`, [id, { factoryOutcome }])
    await syncDirectTurn(client, id, ownerId)
  })
  const start = (event: string, sourceRun?: typeof agentRuns.$inferSelect, wrongAttempt = false) =>
    withProjectResourceLease(ownerId, workspaceId, () => writeTransaction(pool, async client => {
      await authorizeForemanDelegation(client, scope, event, { needsSpec: false, outcome: 'deliverable' })
      await settleForemanTurn(client, scope, event, 'execution')
      const machine = { kind: 'device' as const, deviceId, agentId }
      const input = { userId: ownerId, workspaceId, botId, threadId, environmentId, machine, message: 'Implement the requested change',
        foremanAttemptId: wrongAttempt ? randomUUID() : event }
      const { runId } = await queueStandaloneDevice(client, sourceRun ? { ...input, sourceRun } : input)
      const dispatchKey = sourceRun ? 'thread:' + sourceRun.id + ':' + event : 'standalone:' + randomUUID()
      await drizzle(client).update(agentRuns).set({ dispatchKey, dispatchFingerprint: 'a'.repeat(64), continuesRunId: sourceRun?.id ?? null })
        .where(eq(agentRuns.id, runId))
      await assert.rejects(admitDirectTurn(client, runId, ownerId, workspaceId), { code: 'runInvalid' })
      await assert.rejects(admitDirectTurn(client, runId, ownerId, workspaceId, randomUUID()), { code: 'runInvalid' })
      await admitDirectTurn(client, runId, ownerId, workspaceId, event)
      await admitDirectTurn(client, runId, ownerId, workspaceId, event)
      return runId
    }))
  const { enqueueThreadWorker } = await import('../lib/threads/standalone')
  await assert.rejects(withProjectResourceLease(ownerId, workspaceId, () => writeTransaction(pool, client =>
    enqueueThreadWorker(client, {
      userId: ownerId, workspaceId, botId, threadId, environmentId, machine: { kind: 'device', deviceId, agentId }, message: 'Skip intake',
    }, 'standalone:' + randomUUID(), 'a'.repeat(64)))), { code: 'threadCannotContinue' })
  assert.deepEqual(await records(), [])
  const initial = randomUUID(), task = await admit(initial)
  const first = await start(initial)
  assert.equal(await standaloneRunBound(pool, ownerId, workspaceId, first), threadId)
  assert.deepEqual((await records()).map(row => [row.position, row.stage, row.status, row.runId]), [
    [1, 'clarify', 'passed', null], [2, 'execute', 'pending', first],
  ])
  await assert.rejects(admit(randomUUID()), { code: 'factoryStale' })
  const asOwner = <T>(work: () => Promise<T>) => withActivitySession(ownerId, () =>
    withDesktopReadSession(activityFixtureSession(), { fresh: true, refresh: async () => activityFixtureSession() }, work), workspaceId)
  const reply = (runId: string, retryOriginalSession?: true) => asOwner(() =>
    sendIssueThreadReply({ issueId: null, runId, text: 'Continue', retryOriginalSession }))
  await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [first])
  await pool.query(`UPDATE devices SET harnesses=jsonb_set(harnesses,'{0,activeTurnSteer}','true') WHERE id=$1`, [deviceId])
  const steering = await asOwner(() => sendIssueThreadReply({
    issueId: null, runId: first, requestId: randomUUID(), delivery: 'steer', text: 'Look at the second case',
  }))
  assert.deepEqual(steering, { sent: true, runId: first, continued: false })
  await finish(first)
  assert.equal((await reply(first)).error, 'threadCannotContinue')
  assert.equal((await reply(first, true)).error, 'threadCannotContinue')
  const bypass = await asOwner(() => replyToThread({
    threadId, requestId: randomUUID(), text: 'Skip triage',
  }))
  assert.equal(bypass.error, 'threadCannotContinue')
  assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1', [threadId])).rowCount, 1)
  const done = await records()
  assert.deepEqual(done[1].output.blueprint.transitionIds, ['start', 'start:work', 'triage:2', 'implement:1', 'work:1'])
  const answer = randomUUID()
  await admit(answer)
  await writeTransaction(pool, client => settleForemanTurn(client, scope, answer, 'answer'))
  assert.equal(await standaloneRunBound(pool, ownerId, workspaceId, first), undefined)
  const follow = randomUUID()
  await admit(follow)
  await assert.rejects(start(follow, await source(first), true), { code: 'threadCannotContinue' })
  const second = await start(follow, await source(first))
  assert.equal(await standaloneRunBound(pool, ownerId, workspaceId, second), threadId)
  await writeTransaction(pool, client => syncDirectTurn(client, first, ownerId))
  await finish(second, 'answer')
  const { readWorkspaceBlueprints } = await import('../lib/factory/blueprint-http')
  const { readFactoryFlow } = await import('../lib/factory/public-flow')
  const [execution] = (await readWorkspaceBlueprints(pool, { ownerId, workspaceId, botId })).recentRuns
  assert.equal(execution.stage, 'implement')
  assert.equal(execution.workStatus, 'done')
  assert.deepEqual(execution.transitionIds, ['start', 'start:work', 'triage:2', 'implement:0', 'work:0'])
  const detail = await writeTransaction(pool, async client => {
    const { rows: [row] } = await client.query('SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2', [task.taskId, ownerId])
    return readFactoryFlow(client, row)
  })
  assert.equal(detail.completion, 'answered')
  assert.deepEqual(detail.stages, ['triage', 'implement', 'completed'])
  const last = randomUUID()
  await admit(last)
  await assert.rejects(start(last, await source(first)), { code: 'threadCannotContinue' })
  const history = await records()
  assert.deepEqual(history.slice(0, 2), done)
  assert.equal(history.length, 7)
  assert.ok(history.every(row => row.taskId === task.taskId))
  assert.equal(history[6].status, 'running', 'an invalid continuation rolls back the execution handoff')

  const asking = await start(last, await source(second))
  await writeTransaction(pool, async client => {
    await client.query(`UPDATE agent_runs SET status='stopped',"finishedAt"=now(),"stopReason"='asked_human' WHERE id=$1`, [asking])
    await syncDirectTurn(client, asking, ownerId)
  })
  const resumed = await reply(asking)
  assert.ok(!resumed.error && resumed.continued)
  await writeTransaction(pool, async client => {
    await client.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now() WHERE id=$1`, [resumed.runId])
    await syncDirectTurn(client, resumed.runId, ownerId)
  })
  assert.equal((await reply(resumed.runId)).error, 'threadCannotContinue')
  assert.equal((await reply(asking, true)).error, 'threadCannotContinue')
  const retried = await reply(resumed.runId, true)
  assert.ok(!retried.error && retried.continued)
  assert.equal((await source(retried.runId)).continuesRunId, resumed.runId)
  assert.deepEqual((await records()).slice(-3).map(row => [row.status, row.output.foremanEventId]), [
    ['waiting', last], ['failed', last], ['pending', last],
  ])
})
test('the signed Bot gateway needs an active Blueprint transition before work can start', { skip: !dbUrl }, async t => {
  const savedSecret = process.env.BETTER_AUTH_SECRET
  process.env.BETTER_AUTH_SECRET ??= randomUUID()
  t.after(() => { if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = savedSecret })
  const { pool } = await import('../lib/db')
  const { acceptEveMessage, commitEveIngress } = await import('../lib/eve/submission')
  const { registerSession } = await import('../lib/eve/scope')
  const { handleEveProductRequest } = await import('../lib/eve/product-gateway')
  const { internalEveAuthorization } = await import('../lib/eve/auth')
  const { finishEveTurn } = await import('../lib/eve/settlement')
  const { AgentKitStore } = await import('../lib/agent-kit/store')
  const { DEFAULT_AGENT_DEFINITION } = await import('../lib/agent-kit/builtin')
  const { overrideDeploymentSwitch } = await import('../lib/deployment-switches')
  const { seedFactoryDevice } = await import('./helpers/factory-resource-boundary')
  const { cleanAllowedModels } = await import('./support/allowed-model')
  const { assertBotWorkerDelegation, withAuthorizedBotTool } = await import('../lib/eve/authorize-delegation')
  const { writeTransaction } = await import('../lib/operations/write-transaction')
  const { verifiedDelegation } = await import('../lib/factory/foreman-decision')
  const ownerId = await seedUser(pool, 'hosted-bot-intake')
  const { workspaceId, botId } = await seedCoordinator(ownerId)
  const scope = { ownerId, workspaceId, botId, surface: 'web' as const }
  const enabled = ['factoryRouting', 'factoryLifecycle', 'issueTools', 'agentKit'] as const
  const prior = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  for (const flag of enabled) overrideDeploymentSwitch(flag, true)
  t.after(async () => {
    if (prior === undefined) delete process.env.MIKKA_BYOS_ENABLED
    else process.env.MIKKA_BYOS_ENABLED = prior
    for (const flag of enabled) overrideDeploymentSwitch(flag, undefined)
    await cleanAllowedModels(pool, [ownerId])
    await pool.query('DELETE FROM agent_runs WHERE "userId"=$1', [ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
  })
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network') })
  const { agentId, repoId, deviceId } = await seedFactoryDevice(pool, ownerId, workspaceId)
  const { saveWorkerRoute } = await import('../lib/factory/worker-route')
  await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog"||'{"effortSupport":{"gpt-5":["low","high"]}}'
    WHERE "ownerId"=$1 AND "workspaceId"=$2`, [ownerId, workspaceId])
  const route = { harness: 'codex', model: 'gpt-5', effort: 'high', place: 'inherit', provider: null } as const
  await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', route))
  await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'implementer', { ...route, effort: 'low' }))
  const runDefinition = async (runId: string) => (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition
  const sessionId = 'wrun_' + randomUUID()
  await registerSession(scope, sessionId)
  const kits = new AgentKitStore(pool)
  async function bind(eventId: string) {
    const turnId = randomUUID()
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)', [sessionId, turnId, eventId])
    const execution = await kits.beginExecution(scope, `${sessionId}:${turnId}:0`, 'Bot fixture', { harness: 'ai_sdk', model: 'fixture' },
      { ...DEFAULT_AGENT_DEFINITION, tools: ['intake_factory_request', 'dispatch_factory_task', 'dispatch_run', 'start_web_subagent', 'answer_factory_context'] })
    const invoke = (name: string, input: unknown, operation = 'execute') =>
      handleEveProductRequest(new Request('http://localhost/mikka/api/internal/eve/tools', {
        method: 'POST', headers: { authorization: internalEveAuthorization(scope) },
        body: JSON.stringify({ operation, name, input, callId: randomUUID(), executionId: execution.id, sessionId, turnId }),
      }))
    const intake = { title: 'Specification', rationale: 'The person requested a specification.', needsSpec: true, sourceEventId: eventId }
    const receipt = async () => (await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [eventId])).rows[0].output
    return { eventId, turnId, invoke, intake, receipt }
  }
  async function admit() {
    const request = new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': randomUUID() } })
    const { eventId } = await acceptEveMessage(scope, '/task Write a specification before implementation.', {}, request)
    await commitEveIngress(request)
    return bind(eventId)
  }
  const count = async () => (await pool.query(`SELECT
    (SELECT count(*)::int FROM issues WHERE "userId"=$1) AS issues,
    (SELECT count(*)::int FROM agent_runs WHERE "userId"=$1) AS runs`, [ownerId])).rows[0]
  const stale = await admit(), paused = await admit()
  assert.equal((await stale.invoke('intake_factory_request', stale.intake)).ok, false)
  assert.equal((await paused.invoke('intake_factory_request', stale.intake)).ok, false)
  await pool.query(`UPDATE coordinator_events SET payload=payload||'{"stopRequested":true}'::jsonb WHERE id=$1`, [paused.eventId])
  assert.equal((await paused.invoke('intake_factory_request', paused.intake)).ok, false)
  assert.deepEqual(await count(), { issues: 0, runs: 0 })
  const waiting = await admit()
  const pending = await waiting.invoke('intake_factory_request', { ...waiting.intake, missingPermissions: ['Project access'] })
  assert.equal(pending.status, 200)
  const pendingResult = await pending.json()
  assert.ok(pendingResult.output?.binding, JSON.stringify(pendingResult))
  assert.equal((await waiting.receipt()).delegation, undefined)
  const request = (binding: unknown) => ({ binding, agentId, deviceRepoId: repoId })
  assert.equal((await waiting.invoke('dispatch_factory_task', request(pendingResult.output.binding))).ok, false)
  const issueId = pendingResult.output.binding.issueId
  assert.equal((await waiting.invoke('dispatch_run', { issueId, model: { harness: 'codex' } })).ok, false)
  assert.equal((await waiting.receipt()).delegation, undefined)
  await finishEveTurn(scope, { sessionId, turnId: waiting.turnId, outcome: 'completed', messages: [] })
  assert.equal((await waiting.receipt()).foremanOutcome, 'question')
  const current = await admit()
  assert.equal((await current.invoke('start_web_subagent', { task: 'Read a page.' })).status, 404)
  assert.equal((await current.invoke('intake_factory_request', current.intake, 'approval')).status, 200)
  assert.equal((await current.receipt()).delegation, undefined)
  const intake = await current.invoke('intake_factory_request', current.intake)
  const response = await intake.json()
  assert.ok(response.output?.binding, JSON.stringify(response))
  const { binding } = response.output
  const decision = verifiedDelegation((await current.receipt()).delegation)
  assert.equal(decision.stage, 'spec')
  assert.deepEqual(await count(), { issues: 2, runs: 0 })
  const call = { name: 'dispatch_factory_task', input: request(binding), sessionId, turnId: current.turnId, sourceEventId: current.eventId }
  await withAuthorizedBotTool(scope, call, async () => {
    const check = (issueId: string, stage: string) => writeTransaction(pool, tx => assertBotWorkerDelegation(tx, ownerId, botId, issueId, stage))
    await assert.rejects(check(randomUUID(), 'spec'), { code: 'factorySourceMismatch' })
    await assert.rejects(check(binding.issueId, 'execute'), { code: 'factoryTransition' })
  })
  const worker = await (await current.invoke(call.name, call.input)).json()
  assert.ok(worker.output?.runId, JSON.stringify(worker))
  assert.partialDeepStrictEqual(await runDefinition(worker.output.runId), { harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'high' } })
  const recorded = (await current.receipt()).botDelegation
  assert.deepEqual(recorded, { taskId: binding.taskId, attemptId: binding.attemptId, runId: worker.output.runId })
  const replay = await (await current.invoke(call.name, call.input)).json()
  assert.equal(replay.output?.runId, worker.output.runId, JSON.stringify(replay))
  assert.deepEqual(await count(), { issues: 2, runs: 1 })
  // A committed child survives interruption before the tool result was projected.
  await finishEveTurn(scope, { sessionId, turnId: current.turnId, outcome: 'failed', messages: [] })
  assert.equal((await current.receipt()).foremanOutcome, 'execution')
  assert.deepEqual((await current.receipt()).botDelegation, recorded)
  assert.equal((await current.invoke(call.name, call.input)).ok, false)
  assert.deepEqual(await count(), { issues: 2, runs: 1 })
  await t.test('only a matching worker question and its existing stage can resume', async () => {
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const questionId = randomUUID(), question = 'Which task?'
    await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='asked_human',"sessionId"=$2,
      "startedAt"=now(),"finishedAt"=now(),report=$3 WHERE id=$1`, [recorded.runId, randomUUID(), {
      summary: 'Waiting for context', openQuestions: [question], question: { questionId, kind: 'context', question, options: [] },
    }])
    const { reference } = await factoryRuntimeForBot(botId).questions.record(ownerId, recorded.runId)
    const source = await pool.query('SELECT "sourceEventId" FROM factory_questions WHERE id=$1', [questionId])
    const asking = await bind(source.rows[0].sourceEventId)
    const answer = { reference, answerId: randomUUID(), facts: [{ kind: 'issue', quote: 'Specification' }] }
    assert.equal((await asking.invoke('dispatch_run', { issueId: binding.issueId, model: { harness: 'codex' } })).ok, false)
    assert.equal((await asking.invoke('answer_factory_context', { ...answer, reference: { ...reference, questionId: randomUUID() } })).ok, false)
    assert.deepEqual(await count(), { issues: 2, runs: 1 })
    const resumed = await (await asking.invoke('answer_factory_context', answer)).json()
    assert.ok(resumed.output?.continuationRunId, JSON.stringify(resumed))
    assert.deepEqual(await count(), { issues: 2, runs: 2 })
    assert.deepEqual((await current.receipt()).botDelegation, recorded)
  })
  await t.test('a hosted dispatch can omit the Agent and receives the implementer Worker', async t => {
    const { seedIssue } = await import('./support/workspace-admin-db')
    const { hostedWorkerRepo, scheduledWorkerRequest } = await import('./helpers/hosted-worker')
    const repo = await hostedWorkerRepo(t, pool, ownerId, repoId)
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const turn = await admit()
    const call = { issueId, target: { deviceId }, repo }
    const dispatch = await (await turn.invoke('dispatch_run', call)).json()
    assert.ok(dispatch.output?.runId, JSON.stringify(dispatch))
    const runId = dispatch.output.runId
    assert.equal(verifiedDelegation((await turn.receipt()).delegation).stage, 'execute')
    assert.partialDeepStrictEqual(await runDefinition(runId), {
      harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'low' }, pinnedDeviceId: deviceId,
    })
    assert.equal((await turn.receipt()).botDelegation.runId, runId)
    const scheduled = await scheduledWorkerRequest(pool, scope, deviceId)
    const automation = await bind(scheduled.eventId)
    const result = await (await automation.invoke('dispatch_run', { issueId: scheduled.issueId, repo })).json()
    assert.ok(result.output?.runId, JSON.stringify(result))
    assert.partialDeepStrictEqual(await runDefinition(result.output.runId), {
      harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'low' }, pinnedDeviceId: deviceId,
    })
  })
  await t.test('a new message can supersede a choice during placement', async () => {
    const { seedIssue } = await import('./support/workspace-admin-db')
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const prior = await admit()
    await withAuthorizedBotTool(scope, { sessionId, turnId: prior.turnId, sourceEventId: prior.eventId,
      name: 'dispatch_bot_computer', input: { issueId } }, async () => {
      assert.equal(verifiedDelegation((await prior.receipt()).delegation).stage, 'execute')
      await admit()
      await assert.rejects(writeTransaction(pool, tx => assertBotWorkerDelegation(tx, ownerId, botId, issueId, 'execute')),
        { code: 'factoryStale' })
      assert.equal((await prior.receipt()).botDelegation, undefined)
    })
  })
})
