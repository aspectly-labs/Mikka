import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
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
  const { waitForBotAnswer } = await import('../lib/threads/foreman-home')
  const { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn, foremanFlowSubquery, publicForemanFlow } = await import('../lib/factory/foreman')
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
  const homeFlow = async (expectedQuestionId: string | null = null) => {
    const full = await chatView(ownerId, 200, botId, { versionLimit: 200 })
    const compact = await chatVersion(ownerId, 200, botId)
    assert.equal(full.expectedQuestionId,expectedQuestionId)
    assert.equal(compact.expectedQuestionId,expectedQuestionId)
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
  const openedHome = await task('bot_home')
  assert.equal(openedHome.attemptId, first.eventId)
  const admittedHomeTurn = (await pool.query('SELECT attempt_id,home_event_id,execution_device_id,message,outcome,stop_requested_at FROM factory_thread_turns WHERE attempt_id=$1', [first.eventId])).rows[0]
  assert.deepEqual(admittedHomeTurn, { attempt_id: first.eventId, home_event_id: first.eventId, execution_device_id: null, message: prompt, outcome: null, stop_requested_at: null })
  const { stopForemanTurn } = await import('../lib/threads/foreman-runtime')
  await assert.rejects(stopForemanTurn(ownerId, workspaceId, openedHome.threadId, first.eventId), { code: 'runNotFound' })
  assert.deepEqual((await pool.query('SELECT outcome,stop_requested_at FROM factory_thread_turns WHERE attempt_id=$1', [first.eventId])).rows[0], { outcome: null, stop_requested_at: null })
  assert.deepEqual(await homeFlow(), { stage: 'triage', stages: ['triage'], workStatus: 'working' })
  await waitForBotAnswer(scope, first.eventId)
  assert.equal((await homeFlow(first.eventId))?.needsYou?.kind, 'question')
  await Promise.all([first.finish(assistant), first.finish(assistant)])
  assert.deepEqual(await homeFlow(), answer)
  const settledHomeTurn = (await pool.query('SELECT outcome,response,worker_run_id,finished_at IS NOT NULL AS done FROM factory_thread_turns WHERE attempt_id=$1', [first.eventId])).rows[0]
  assert.deepEqual(settledHomeTurn, { outcome: 'answer', response, worker_run_id: null, done: true })
  const answered = await task('bot_home')
  assert.equal(answered.stage, 'approval')
  assert.equal(answered.runId, null)
  assert.equal(answered.issueId, null)
  assert.equal(answered.candidateId, null)
  assert.deepEqual(answered.output.blueprint.transitionIds, ['start', 'start:work', 'triage:0', 'work:2', 'handoff:1'])
  const homeGraph = await readWorkspaceBlueprints(pool, { ownerId, workspaceId, botId })
  assert.equal(homeGraph.stageCounts.handoff.total, 1)
  assert.equal(homeGraph.recentRuns[0].homeBotId, botId)
  assert.equal(homeGraph.recentRuns[0].threadId, openedHome.threadId)
  assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "userId"=$1', [ownerId])).rowCount, 0)
  await t.test('hosted Bot answers require the still-waiting source under the chat lock', async () => {
    const first = await admit()
    await waitForBotAnswer(scope,first.eventId)
    const post = async (expectedQuestionId?: string | null, id:string=randomUUID()) => {
      const request = new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': id } })
      const { eventId } = await acceptEveMessage(scope, 'Ship the preview', expectedQuestionId === undefined ? {} : { expectedQuestionId }, request)
      await commitEveIngress(request)
      return eventId
    }
    const count = async () => (await pool.query('SELECT count(*) FROM coordinator_events WHERE "userId"=$1 AND "botId"=$2',[ownerId,botId])).rows[0].count
    const before = await count()
    await assert.rejects(post(),{code:'threadReplaced'})
    await assert.rejects(post(null),{code:'threadReplaced'})
    await assert.rejects(post(randomUUID()),{code:'threadReplaced'})
    assert.equal(await count(),before)
    const id = randomUUID()
    const second = await post(first.eventId,id)
    await waitForBotAnswer(scope,second)
    assert.equal((await homeFlow(second))?.needsYou?.kind,'question')
    const accepted = await count()
    await assert.rejects(post(first.eventId),{code:'threadReplaced'})
    assert.equal(await post(first.eventId,id),second)
    await assert.rejects(post(second,id),{message:'submissionConflict'})
    assert.equal(await count(),accepted)
    const race = await Promise.allSettled([post(second), post(second)])
    const winner = race.find(outcome => outcome.status === 'fulfilled')
    const stale = race.find(outcome => outcome.status === 'rejected')
    assert.ok(winner && stale)
    assert.equal(stale.reason.code, 'threadReplaced')
    assert.equal((await task('bot_home')).attemptId, winner.value)
    await assert.rejects(post(second),{code:'threadReplaced'})
    await homeFlow()
  })
  const old = await admit(), current = await admit()
  assert.equal((await pool.query('SELECT outcome FROM factory_thread_turns WHERE attempt_id=$1', [old.eventId])).rows[0].outcome, 'cancelled')
  await old.finish(assistant)
  assert.equal((await task('bot_home')).attemptId, current.eventId)
  await current.finish([{ role: 'assistant', content: [{ type: 'reasoning', text: 'private reasoning' }] }])
  assert.equal((await homeFlow())?.needsYou?.kind, 'failed')
  assert.equal((await pool.query('SELECT outcome FROM factory_thread_turns WHERE attempt_id=$1', [current.eventId])).rows[0].outcome, 'failed')
  await (await admit()).finish(assistant, 'cancelled')
  assert.equal((await homeFlow())?.stage, 'cancelled')
  const dispatch = (runId: string) => [
    { role: 'assistant', content: [{ type: 'tool-call', toolName: 'dispatch_run', toolCallId: 'dispatch' }, { type: 'text', text: 'Queued' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolName: 'dispatch_run', toolCallId: 'dispatch', output: { type: 'json', value: { runId } } }] },
  ]
  const agentId = await seedAgent(pool, ownerId)
  const otherBot = await seedBoundBot(pool, workspaceId, ownerId)
  const run = (botId: string) => seedWorkRun(pool, { userId: ownerId, botId, workspaceId, agentId, status: 'queued' })
  const homeThreadId = (await pool.query<{ id: string }>(`SELECT id FROM threads WHERE owner_id=$1 AND bot_id=$2 AND kind='bot_home'`, [ownerId, botId])).rows[0].id
  for (const [unrelatedBot, label] of [[otherBot, 'a foreign Bot run is not a delegation'], [botId, 'an unrelated run on this Bot is not a delegation']] as const) {
    const attempt = await admit()
    const unrelatedRunId = await run(unrelatedBot)
    await db.transaction(tx => authorizeForemanDelegation(tx, { ownerId, workspaceId, botId, threadId: homeThreadId }, attempt.eventId, { outcome: 'deliverable', needsSpec: false }))
    await pool.query(`UPDATE factory_attempts SET output=output||jsonb_build_object('botDelegation',jsonb_build_object('taskId',$2::uuid,'attemptId',$3::uuid,'runId',$4::uuid)) WHERE id=$1`,
      [attempt.eventId, randomUUID(), randomUUID(), unrelatedRunId])
    await attempt.finish(dispatch(unrelatedRunId))
    assert.equal((await homeFlow())?.needsYou?.kind, 'failed', label)
  }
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
  for (const expectedQuestionId of [undefined, randomUUID()]) {
    await assert.rejects(db.transaction(tx => admitForemanTurn(tx, { ...target, expectedQuestionId }, next)), { code: 'threadReplaced' })
  }
  await db.transaction(tx => admitForemanTurn(tx, { ...target, expectedQuestionId: eventId }, next))
  await settle(next, 'answer')
  const receipt = await task('work')
  await settle(eventId, 'question')
  assert.deepEqual(await task('work'), receipt)
  const [projected] = await db.select({ flow: foremanFlowSubquery(ownerId, sql`th.id`) }).from(sql`threads th`).where(sql`th.id=${work.id}`)
  assert.ok(projected.flow)
  assert.deepEqual(projected.flow.visited, ['clarify','approval'])
  assert.deepEqual(publicForemanFlow(projected.flow), answer)
  assert.equal(publicForemanFlow({...projected.flow,visited:['clarify']}),undefined, 'status cannot stand in for a handoff')
  for (const changed of [{ botId: otherBot }, { workspaceId: randomUUID() }, { ownerId: 'other' }]) {
    await assert.rejects(db.transaction(tx => admitForemanTurn(tx, { ...target, ...changed }, randomUUID())), { code: 'factoryNotFound' })
  }
  await assert.rejects(db.transaction(tx => admitForemanTurn(tx, target, first.eventId)), { code: 'factorySourceMismatch' })
  const ledger = await pool.query(`SELECT t.route,a.output,e.request,e.result FROM factory_tasks t
    JOIN factory_attempts a ON a."taskId"=t.id LEFT JOIN factory_events e ON e."taskId"=t.id WHERE t."userId"=$1`, [ownerId])
  for (const privateText of [prompt, response, 'private reasoning']) assert.ok(!JSON.stringify(ledger.rows).includes(privateText))
})

test('a hosted Thread recovers after a rejected send and a Stop racing delivery', { skip: !dbUrl }, async t => {
  const origin = 'http://127.0.0.1:3100'
  t.mock.property(process, 'env', { ...process.env, BETTER_AUTH_SECRET: randomUUID(), BETTER_AUTH_URL: origin,
    MIKKA_APP_ORIGIN: origin, MIKKA_EVE_ORIGIN: origin + '/mikka/api/agents', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { pool } = await import('../lib/db')
  const { withDesktopReadSession } = await import('../lib/desktop-rpc/session')
  const { startThread, replyToThread, stopThread } = await import('../app/actions/agents')
  const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
  const { localRunFixture } = await import('./support/local-run-fixture')
  const { handleForemanRequest } = await import('../lib/eve/foreman/channel')
  const { foremanHost } = await import('../lib/eve/foreman/host')
  const { handleEveProductRequest } = await import('../lib/eve/product-gateway')
  const ownerId = await seedUser(pool, 'foreman-delivery')
  const { workspaceId, botId } = await seedCoordinator(ownerId)
  t.after(async () => {
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId"=$1', [ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
  })
  const { addKey } = await localRunFixture(pool, [ownerId], 'foreman-delivery')
  const key = await addKey(ownerId, 'anthropic', ['test-model'])
  const identity = { expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId }
  const asOwner = <T>(work: () => Promise<T>) => withActivitySession(ownerId, () =>
    withDesktopReadSession(activityFixtureSession(), { fresh: true, refresh: async () => activityFixtureSession() }, work), workspaceId)
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const session = {
    id: randomUUID(), stream: () => [],
    async send(message: string) {
      if (message === 'Reject before admission') throw new Error('session unavailable')
      if (message === 'Stop before admission') {
        started.resolve()
        await release.promise
      }
      return { deliveryId: randomUUID() }
    },
  }
  const args = { resolveSession: async () => session } as unknown as import('eve/channels').RouteHandlerArgs
  let beforeStop: (() => Promise<void>) | undefined
  let loseResponse = false
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const request = new Request(url, init)
    if (url.pathname === '/mikka/api/internal/eve/tools') return handleEveProductRequest(request)
    assert.equal(url.pathname, '/mikka/api/agents/eve/v1/mikka/thread-foreman')
    if (JSON.parse(String(init.body)).operation === 'stop') await beforeStop?.()
    const response = await handleForemanRequest(request, args, foremanHost)
    if (loseResponse) throw new Error('connection closed after acceptance')
    return response
  })
  const input = { ...identity, requestId: randomUUID(), botId, message: 'Reject before admission',
    foremanModel: { id: apiKeyOptionId(key.id, 'test-model') } }
  const { threadId } = await asOwner(() => startThread(input))
  const state = async () => (await pool.query(`SELECT f.attempt_id, f.outcome, f.session_id, f.failure_code, f.response,
      f.runtime#>>'{modelSelection,keyId}' AS account, a.output->>'foremanOutcome' AS decision
    FROM factory_thread_turns f JOIN factory_attempts a ON a.id=f.attempt_id WHERE f.thread_id=$1 ORDER BY f.created_at DESC`, [threadId])).rows
  const [first] = await state()
  assert.equal(first.session_id, session.id)
  assert.equal(first.outcome, 'failed')
  assert.equal(first.failure_code, 'coordinatorUnavailable')
  assert.deepEqual(await asOwner(() => startThread(input)), { threadId, duplicate: true })
  const reply = (expectedTurnId: string, text: string) => asOwner(() => replyToThread({
    ...identity, requestId: randomUUID(), threadId, expectedTurnId, text,
  }))
  const stop = (expectedTurnId: string) => asOwner(() => stopThread({ threadId, expectedTurnId }))
  const pending = reply(first.attempt_id, 'Stop before admission')
  assert.equal(await Promise.race([started.promise, pending]), undefined)
  const [second] = await state()
  try {
    const stopped = await stop(second.attempt_id)
    assert.deepEqual(stopped, { stoppedTurnId: second.attempt_id, stoppedRunIds: [] })
    assert.equal((await state())[0].outcome, 'cancelled')
  } finally { release.resolve() }
  const accepted = { threadId, sent: true, duplicate: false }
  assert.deepEqual(await pending, accepted)
  loseResponse = true
  assert.deepEqual(await reply(second.attempt_id, 'Still accepted'), accepted)
  loseResponse = false
  const [third] = await state()
  assert.equal(third.outcome, null)
  const finish = (attemptId: string, kind: 'execution' | 'answer') => foremanHost.finishForemanTurn(
    { ownerId, workspaceId, botId, threadId, attemptId }, session.id, { kind, text: 'Only the answer belongs here' })
  await finish(second.attempt_id, 'execution')
  // The original callback can commit cancellation while Stop is in transit.
  beforeStop = () => finish(third.attempt_id, 'execution')
  assert.deepEqual(await stop(third.attempt_id), { stoppedTurnId: third.attempt_id, stoppedRunIds: [] })
  assert.deepEqual(await reply(third.attempt_id, 'Follow up'), accepted)
  await finish((await state())[0].attempt_id, 'answer')
  assert.deepEqual((await state()).map(row => [row.outcome, row.decision, row.response, row.account]), [
    ['answer', 'answer', 'Only the answer belongs here', key.id],
    ['cancelled', 'cancelled', null, key.id],
    ['cancelled', 'cancelled', null, key.id],
    ['failed', 'failed', null, key.id],
  ])
  assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE thread_id=$1', [threadId])).rowCount, 0)
})

test('only the current Foreman execution can resume the latest finished native worker', { skip: !dbUrl }, async t => {
  const previous = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (previous === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = previous })
  const { db, pool } = await import('../lib/db')
  const { withDesktopReadSession } = await import('../lib/desktop-rpc/session')
  const { replyToThread } = await import('../app/actions/agents')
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
  const { ALLOWED_MODEL, seedAllowedModel, cleanAllowedModels } = await import('./support/allowed-model')
  const { seedWorkerAssignments } = await import('./support/worker-routing')
  const { withFactoryTransaction } = await import('../lib/factory/transaction')
  const { selectThreadWorker } = await import('../lib/threads/worker-selection')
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
  const { connectionId } = await seedAllowedModel(pool, ownerId, { workspaceId, deviceIds: [deviceId] })
  await seedWorkerAssignments(pool, scope, { place: 'device', deviceId, agentId, harness: 'codex',
    model: ALLOWED_MODEL, source: { kind: 'subscription', connectionId } })
  const admit = (event: string) => writeTransaction(pool, client => admitForemanTurn(client, scope, event))
  const records = async () => (await pool.query(`SELECT a.id,a.position,a.status,a.stage,a."runId",a.output,a."finishedAt",a."taskId"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE t."threadId"=$1 ORDER BY a.position`, [threadId])).rows
  const source = async (id: string) => (await db.select().from(agentRuns).where(eq(agentRuns.id, id)))[0]
  const finish = async (id: string, factoryOutcome: 'deliverable' | 'answer' = 'deliverable') => writeTransaction(pool, async client => {
    await client.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now(),report=$2 WHERE id=$1`, [id, { factoryOutcome }])
    await syncDirectTurn(client, id, ownerId)
  })
  const start = (event: string, sourceRun?: typeof agentRuns.$inferSelect, wrongAttempt = false) =>
    withProjectResourceLease(ownerId, workspaceId, () => withFactoryTransaction(pool, async client => {
      await authorizeForemanDelegation(client, scope, event, { needsSpec: false, outcome: 'deliverable' })
      await settleForemanTurn(client, scope, event, 'execution')
      const machine = { kind: 'device' as const, deviceId, agentId }
      const input = { userId: ownerId, workspaceId, botId, threadId, environmentId, machine, message: 'Implement the requested change',
        foremanAttemptId: wrongAttempt ? randomUUID() : event }
      const { runId } = await queueStandaloneDevice(client, sourceRun ? { ...input, sourceRun }
        : { ...input, selection: await selectThreadWorker(client, input, 'execute') })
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
  const reply = (runId: string) => asOwner(() =>
    replyToThread({ threadId, expectedLatestRunId: runId, requestId: randomUUID(), text: 'Continue' }))
  await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [first])
  await pool.query(`UPDATE devices SET harnesses=jsonb_set(harnesses,'{0,activeTurnSteer}','true') WHERE id=$1`, [deviceId])
  const steering = await asOwner(() => replyToThread({
    threadId, requestId: randomUUID(), delivery: 'steer', text: 'Look at the second case',
  }))
  assert.deepEqual(steering, { sent: true, runId: first, continued: false })
  await finish(first)
  assert.equal((await reply(first)).error, 'threadCannotContinue')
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
  assert.equal(execution.homeBotId, null)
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
  assert.equal((await reply(asking)).error, 'threadReplaced')
  assert.deepEqual((await records()).slice(-2).map(row => [row.status, row.output.foremanEventId]), [
    ['waiting', last], ['failed', last],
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
  const { rows: [account] } = await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog"||'{"effortSupport":{"gpt-5":["low","high"]}}'
    WHERE "ownerId"=$1 AND "workspaceId"=$2 RETURNING id`, [ownerId, workspaceId])
  const route = { harness: 'codex', model: 'gpt-5', effort: 'high', place: 'device', deviceId, agentId, provider: null,
    source: { kind: 'subscription', connectionId: account.id } } as const
  const claude = await (await import('./helpers/hosted-worker')).addClaudeWorker(pool, scope, deviceId)
  await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', { ...route, agentId: claude.agentId, harness: 'claude_code', model: claude.model, source: { kind: 'subscription', connectionId: claude.connection } }))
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
  async function admit(expectedQuestionId?:string) {
    const request = new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': randomUUID() } })
    const { eventId } = await acceptEveMessage(scope, '/task Write a specification before implementation.', { expectedQuestionId }, request)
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
  const request = (binding: unknown) => ({ binding, deviceRepoId: repoId })
  assert.equal((await waiting.invoke('dispatch_factory_task', request(pendingResult.output.binding))).ok, false)
  const issueId = pendingResult.output.binding.issueId
  assert.equal((await waiting.invoke('dispatch_run', { issueId })).ok, false)
  assert.equal((await waiting.receipt()).delegation, undefined)
  await finishEveTurn(scope, { sessionId, turnId: waiting.turnId, outcome: 'completed', messages: [] })
  assert.equal((await waiting.receipt()).foremanOutcome, 'question')
  const current = await admit(waiting.eventId)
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
  for (const override of [{ agentId }, { profileId: 'default' }, { plannerId: 'default' }])
    assert.equal((await current.invoke(call.name, { ...call.input, ...override })).ok, false)
  assert.deepEqual(await count(), { issues: 2, runs: 0 })
  const worker = await (await current.invoke(call.name, call.input)).json()
  assert.ok(worker.output?.runId, JSON.stringify(worker))
  assert.partialDeepStrictEqual(await runDefinition(worker.output.runId), { harness: 'claude_code', model: claude.model, modelDispatch: { effort: 'high' } })
  const placed = await pool.query('SELECT "deviceId","agentId","deviceRepoId" FROM agent_runs WHERE id=$1', [worker.output.runId])
  assert.deepEqual(placed.rows[0], { deviceId, agentId: claude.agentId, deviceRepoId: repoId })
  // A changed preference cannot alter the committed run or its original-session question continuation.
  await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', route))
  const recorded = (await current.receipt()).botDelegation
  assert.deepEqual(recorded, { taskId: binding.taskId, attemptId: binding.attemptId, runId: worker.output.runId })
  const changed = await (await current.invoke(call.name, { ...call.input, note: 'Different request' })).json()
  assert.equal(changed.output?.error, 'factoryReplayMismatch', JSON.stringify(changed))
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
    assert.equal((await asking.invoke('dispatch_run', { issueId: binding.issueId })).ok, false)
    assert.equal((await asking.invoke('answer_factory_context', { ...answer, reference: { ...reference, questionId: randomUUID() } })).ok, false)
    assert.deepEqual(await count(), { issues: 2, runs: 1 })
    const resumed = await (await asking.invoke('answer_factory_context', answer)).json()
    assert.ok(resumed.output?.continuationRunId, JSON.stringify(resumed))
    assert.partialDeepStrictEqual(await runDefinition(resumed.output.continuationRunId), { harness: 'claude_code', model: claude.model })
    assert.deepEqual(await count(), { issues: 2, runs: 2 })
    assert.deepEqual((await current.receipt()).botDelegation, recorded)
  })
  await t.test('a hosted dispatch can use only the Worker chosen by the owner', async t => {
    const { seedIssue } = await import('./support/workspace-admin-db')
    const { hostedWorkerRepo, scheduledWorkerRequest } = await import('./helpers/hosted-worker')
    const repo = await hostedWorkerRepo(t, pool, ownerId, repoId)
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const turn = await admit()
    const call = { issueId, repo }
    const { createWorkspaceWorker } = await import('../lib/factory/worker-service')
    const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
    const alternate = await createWorkspaceWorker(new AgentProfileStore(pool), scope, {
      name: 'Alternate implementer', instructions: 'Build the feature.', routing: route,
    })
    for (const override of [{ profileId: alternate.id }, { agentId: claude.agentId }, { target: 'cloud' }, { model: { harness: 'claude_code' } }])
      assert.equal((await turn.invoke('dispatch_run', { ...call, ...override })).ok, false)
    assert.equal((await turn.receipt()).delegation, undefined)
    const dispatch = await (await turn.invoke('dispatch_run', call)).json()
    assert.ok(dispatch.output?.runId, JSON.stringify(dispatch))
    const runId = dispatch.output.runId
    assert.equal(verifiedDelegation((await turn.receipt()).delegation).stage, 'execute')
    assert.partialDeepStrictEqual(await runDefinition(runId), {
      harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'low' }, pinnedDeviceId: deviceId,
    })
    assert.equal((await turn.receipt()).botDelegation.runId, runId)
    await t.test('an authorized GitHub trigger reaches the configured Worker as separate evidence', async () => {
      const scheduled = await scheduledWorkerRequest(pool, scope, repo)
      const { firstWorkerAnchor } = await import('../lib/tenant-data/foreman-work')
      const { rows: [original] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [runId])
      assert.equal(await firstWorkerAnchor(pool, ownerId, original.thread_id, scheduled.runId), undefined)
      const { readFactoryInput } = await import('../lib/factory/worker-input')
      const { rows: [worker] } = await pool.query('SELECT "taskId" FROM factory_attempts WHERE "runId"=$1', [scheduled.runId])
      const scheduledWorker = await runDefinition(scheduled.runId)
      const input = await readFactoryInput(pool, worker.taskId, scheduledWorker.inputDigest)
      assert.ok(input)
      assert.equal(input.prompt, scheduled.prompt)
      assert.deepEqual(input.inputContext.filter(block => block.text.includes('<github_event>')),
        [{ kind: 'evidence', text: scheduled.evidence }])
      assert.partialDeepStrictEqual(scheduledWorker, {
        harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'low' }, pinnedDeviceId: deviceId,
      })
    })

    await writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', { ...route, agentId: claude.agentId, harness: 'claude_code', model: claude.model, source: { kind: 'subscription', connectionId: claude.connection } }))
    const foremanModel = { id: 'device:' + deviceId + ':device-eve' }
    await t.test('a Bot-dispatched thread admits its first private follow-up from the real worker', async t => {
      const { firstWorkerAnchor } = await import('../lib/tenant-data/foreman-work')
      const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
      const { replyFactoryThread } = await import('../lib/threads/foreman-intake')
      const { persistRunCompletion } = await import('../lib/run-publications')
      const { finishNativeDelegation, pairForeman } = await import('./support/native-thread')
      const { rows: [{threadId}] } = await pool.query('SELECT thread_id AS "threadId" FROM agent_runs WHERE id=$1',[runId])
      const anchor = await firstWorkerAnchor(pool,ownerId,threadId,runId)
      assert.equal(anchor?.botId,botId)
      assert.equal(anchor?.deviceId,deviceId)
      const request = {expectedOwnerId:ownerId,expectedWorkspaceId:workspaceId,expectedLatestRunId:runId,
        threadId,requestId:randomUUID(),expectedTurnId:null,foremanModel,text:'Why did you make that change?'}
      const prior = async () => (await pool.query(`SELECT t.id,t.route,t."sourceEventId",t."attemptId",t."candidateId"
        FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1`,[runId])).rows[0]
      const actor = await pairForeman(ownerId, deviceId, 'device-eve')
      try {
        await assert.rejects(admit(), { code: 'threadModelUnavailable' })
        await assert.rejects(replyFactoryThread(scope, { ...request, foremanModel: undefined }), { code: 'threadModelUnavailable' })
        await assert.rejects(replyFactoryThread(scope,request),{code:'threadCannotContinue'})
        await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now()-interval '2 seconds' WHERE id=$1`,[runId,randomUUID()])
        await persistRunCompletion(ownerId,runId,{stopReason:'submitted',report:{
          summary:'Implemented the glossary.',filesChanged:[],verify:{status:'passed'},openQuestions:[],nextStep:'Read the glossary.',
        }})
        const runtime=(await import('../lib/factory/runtime')).factoryRuntimeForBot(botId)
        await runtime.reconcile.run(ownerId,runId)
        const initial=await prior()
        const other = { ownerId, deviceId:randomUUID(), tokenId:randomUUID() }
        await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"sessionOpenedAt")
          SELECT $2,"ownerId",name,'local',true,now() FROM devices WHERE id=$1`,[deviceId,other.deviceId])
        await relayForeman(other,{action:'configure',model:'device-eve'})
        t.after(async () => { await relayForeman(other,{action:'configure',model:null}) })
        const { getBotModelMenu } = await import('../app/actions/execution-settings')
        const menu = await withActivitySession(ownerId,() => getBotModelMenu(botId,workspaceId,threadId),workspaceId)
        assert.deepEqual(menu.groups.flatMap(group => group.options.map(option => option.id)),[foremanModel.id])
        await assert.rejects(replyFactoryThread(scope,{...request,foremanModel:{id:'device:'+other.deviceId+':device-eve'}}),
          {code:'threadModelUnavailable'})
        const admitted=await Promise.all(Array.from({length:4},()=>replyFactoryThread(scope,request)))
        assert.equal(admitted.filter(receipt=>!receipt.duplicate).length,1)
        assert.ok(admitted.every(receipt=>receipt.threadId===threadId))
        await assert.rejects(replyFactoryThread(scope,{...request,text:'Different request'}),{code:'submissionConflict'})
        assert.equal(await readDeviceForemanCommand(other),null)
        const command=await readDeviceForemanCommand(actor)
        assert.ok(command)
        assert.equal(command.threadId,threadId)
        const {attemptId,previousWork}=command
        assert.equal(previousWork?.summary,'Implemented the glossary.')
        assert.equal(await firstWorkerAnchor(pool,ownerId,threadId,runId),undefined)
        await assert.rejects(replyFactoryThread(scope,{...request,requestId:randomUUID()}),{code:'threadReplaced'})
        assert.deepEqual(await relayForeman(actor,{action:'finish',attemptId,result:{kind:'answer',text:'To clarify the terms.'}}),{accepted:true})
        assert.deepEqual(await prior(),initial)
        assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1',[threadId])).rowCount,1)
        assert.equal((await pool.query('SELECT attempt_id FROM factory_thread_turns WHERE thread_id=$1',[threadId])).rowCount,1)
        const text='Add one more example.'
        await replyFactoryThread(scope,{...request,text,requestId:randomUUID(),expectedTurnId:attemptId})
        const next=await finishNativeDelegation(ownerId,threadId,deviceId,text)
        const {rows:[work]}=await pool.query(`SELECT r.thread_id,a."taskId",r."deviceId",r."continuesRunId",r."issueId" FROM agent_runs r
          JOIN factory_attempts a ON a."runId"=r.id WHERE r.id=$1`,[next.runId])
        assert.deepEqual(work,{thread_id:threadId,taskId:initial.id,deviceId,continuesRunId:runId,issueId})
        assert.deepEqual((await prior()).route,initial.route)
      } finally {await relayForeman(actor,{action:'configure',model:null})}
    })

    await t.test('requested changes return to Claude on the same thread before the owner approves a handoff to Codex', async t => {
      const { assertApprovedThread } = await import('./helpers/factory-stage-thread')
      const { startFactoryThread } = await import('../lib/threads/foreman-intake')
      const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
      const { persistRunCompletion } = await import('../lib/run-publications')
      const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
      const { automaticFactoryDispatch } = await import('../lib/factory/automatic-dispatch')
      const { createFactorySpecApproval } = await import('../lib/factory/spec-approval')
      const { withFactoryBackgroundWorkspace } = await import('../lib/factory/background-workspace')
      const { handleFactoryFlow } = await import('../lib/factory/flow-http')
      const device = { ownerId, deviceId, tokenId: randomUUID() }
      const { rows: [{ environmentId }] } = await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [botId])
      await relayForeman(device, { action: 'configure', model: 'device-eve' })
      try {
        const { threadId } = await startFactoryThread(scope, {
          expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId: randomUUID(), botId,
          delivery: 'pull_request', needsSpec: true, repositoryKey: 'v2/github.com/' + repo, environmentId, foremanModel, message: 'Plan this change before implementation.',
        })
        const command = await readDeviceForemanCommand(device)
        assert.ok(command)
        const { attemptId } = command
        assert.equal(command.threadId, threadId)
        assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId,
          result: { kind: 'execution', text: 'Write the plan first.' } }), { accepted: true })
        const { rows: [turn] } = await pool.query('SELECT outcome,failure_code,worker_run_id FROM factory_thread_turns WHERE attempt_id=$1', [attemptId])
        assert.equal(turn.outcome, 'execution', JSON.stringify(turn))
        const { rows: [plan] } = await pool.query(`SELECT r.*,a."taskId" FROM agent_runs r
          JOIN factory_attempts a ON a."runId"=r.id WHERE r.id=$1`, [turn.worker_run_id])
        assert.equal(plan.thread_id, threadId)
        assert.equal(plan.kind, 'plan')
        assert.partialDeepStrictEqual(plan.agentDefinition, { harness: 'claude_code', model: claude.model, modelDispatch: { effort: 'high' } })
        await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now()-interval '1 second' WHERE id=$1`, [plan.id, randomUUID()])
        await persistRunCompletion(ownerId, plan.id, { stopReason: 'submitted', report: {
          summary: 'Implement the approved local change and run the regression test.', filesChanged: [], verify: { status: 'not_run' },
          openQuestions: [], nextStep: 'Approve this plan.',
        } })
        const runtime = factoryRuntimeForBot(botId)
        await runtime.reconcile.run(ownerId, plan.id)
        const { task } = await runtime.store.read(ownerId, plan.taskId)
        assert.equal(task.status, 'passed')
        await t.test('a private answer leaves the original plan pending and eligible for approval', async () => {
          const { replyFactoryThread } = await import('../lib/threads/foreman-intake')
          const { conversationDirectory } = await import('../lib/conversation-directory')
          const { inbox } = await import('../lib/inbox/runtime')
          const directory = async () => (await conversationDirectory(pool, ownerId, workspaceId, { botId })).items
            .filter(row => row.threadId === threadId)
          const [before] = await directory()
          assert.equal(before.attentionKind, 'spec_review')
          await replyFactoryThread(scope, { threadId, expectedLatestRunId: plan.id, expectedTurnId: attemptId,
            expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId: randomUUID(), foremanModel,
            text: 'What does this plan change?' })
          const answer = await readDeviceForemanCommand(device)
          assert.ok(answer && answer.threadId === threadId)
          assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId: answer.attemptId,
            result: { kind: 'answer', text: 'The plan adds a regression test.' } }), { accepted: true })
          const after = await directory()
          assert.deepEqual(after.map(row => [row.id, row.issueId, row.state, row.workStatus, row.attentionKind]),
            [[plan.id, plan.issueId, 'waiting', 'needs_you', 'spec_review']])
          assert.ok(after[0].at > before.at)
          const pending = await inbox().list(ownerId, workspaceId, 'pending', 50, undefined, botId)
          assert.deepEqual(pending.items.filter(row => row.threadId === threadId).map(row =>
            [row.factoryTaskId, row.factoryRevision, row.runId, row.attentionKind]), [[task.id, task.revision, plan.id, 'spec_review']])
          // Neither the finished Worker nor the answer keeps an old plan active. The pending decision must.
          await pool.query(`UPDATE agent_runs SET "createdAt"="createdAt"-interval '100 days',
            "updatedAt"="updatedAt"-interval '100 days', "lastReplyAt"="lastReplyAt"-interval '100 days' WHERE id=$1`, [plan.id])
          await pool.query(`UPDATE factory_thread_turns SET created_at=created_at-interval '100 days',
            finished_at=finished_at-interval '100 days' WHERE thread_id=$1`, [threadId])
          const [aged] = await directory()
          const active = await conversationDirectory(pool, ownerId, workspaceId, { botId, activity: true })
          assert.deepEqual(active.items.filter(row => row.threadId === threadId), [aged])
          assert.equal(aged.attentionKind, 'spec_review')
          assert.ok(Date.parse(aged.at) < Date.now() - 90 * 86400000)
        })
        // A second work thread shares the issue, Bot and Environment.
        // The approved stage must follow the plan's exact thread.
        const siblingId = await seedWorkRun(pool, { userId: ownerId, workspaceId, botId, issueId: plan.issueId, agentId: plan.agentId })
        const sessionId = randomUUID()
        await pool.query(`INSERT INTO "session" (id,token,"userId","expiresAt","createdAt","updatedAt") VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`,
          [sessionId, randomUUID(), ownerId])
        const approve = createFactorySpecApproval(pool, runtime.store, automaticFactoryDispatch(pool))
        const origin = 'https://mikka.example'
        const readPreview = (userId = ownerId) => withFactoryBackgroundWorkspace(pool, ownerId, { kind: 'task', id: task.id }, () => handleFactoryFlow(pool, runtime.store, approve, {
          actor: { userId, sessionId }, authorization: null, method: 'GET', taskId: task.id,
          origin, url: origin + '/api/factory/tasks/' + task.id + '/flow',
        }))
        const preview = await readPreview()
        assert.equal(preview.status, 200)
        assert.equal(preview.body.specification.previousRevision, undefined)
        const decide = (operation: string, input: object) =>
          withFactoryBackgroundWorkspace(pool, ownerId, { kind: 'task', id: task.id }, () => handleFactoryFlow(pool, runtime.store, approve, {
            actor: { userId: ownerId, sessionId }, authorization: null, method: 'POST', origin, url: origin + '/api/factory/tasks/' + task.id + '/flow',
            taskId: task.id, body: { operation, input },
          }))
        const original = { specificationDigest: preview.body.specification.digest, binding: { taskId: task.id, revision: task.revision }, eventId: randomUUID() }
        const feedback = 'Add a regression test for the signed-out case. Do not implement yet.'
        const request = { ...original, runId: plan.id, feedback }
        assert.equal((await decide('revise_spec', { ...request, feedback: ' ' })).status, 422)
        assert.equal((await decide('revise_spec', { ...request, runId: randomUUID() })).status, 409)
        assert.equal((await decide('revise_spec', { ...request, specificationDigest: null })).status, 409)
        // A refused launch must roll the whole decision back, including its
        // event ID. A retry uses the same draft and starts only one planner.
        const refused = createFactorySpecApproval(pool, runtime.store, async () => undefined)
        await assert.rejects(withFactoryBackgroundWorkspace(pool, ownerId, { kind: 'task', id: task.id }, () =>
          refused({ userId: ownerId, sessionId }, request)), { code: 'factoryRunMismatch' })
        const offered = await Promise.all([decide('revise_spec', request), decide('revise_spec', request)])
        assert.deepEqual(offered.map(r => r.status), [200, 200], JSON.stringify(offered))
        assert.deepEqual(offered.map(r => r.body.replayed).sort(), [false, true])
        assert.ok(offered.every(r => r.body.stage === 'spec' && r.body.binding.taskId === task.id))
        assert.equal((await decide('revise_spec', { ...request, feedback: 'conflict' })).status, 409)
        assert.equal((await decide('approve_spec', original)).status, 409)
        const plans = await pool.query(`SELECT r.*, a.output FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id
          WHERE a."taskId"=$1 ORDER BY a.position`, [task.id])
        assert.equal(plans.rowCount, 2, 'one revision with no implementation')
        const revised = plans.rows[1]
        assert.partialDeepStrictEqual(revised, {
          kind: 'plan', deviceId, agentId: plan.agentId, deviceRepoId: plan.deviceRepoId, thread_id: threadId,
          continuesRunId: plan.id, agentDefinition: { harness: 'claude_code', model: claude.model, modelDispatch: { effort: 'high' } },
          output: { requestEpoch: task.sourceEventId, blueprint: { transitionIds: ['spec:1'] } },
        })
        assert.equal(revised.agentDefinition.subscription.bindingId, plan.agentDefinition.subscription.bindingId)
        assert.equal((await pool.query('SELECT 1 FROM factory_spec_approvals WHERE "taskId"=$1', [task.id])).rowCount, 0)
        const { readFactoryInput } = await import('../lib/factory/worker-input')
        const revisedInput = await readFactoryInput(pool, task.id, revised.agentDefinition.inputDigest)
        assert.equal(revisedInput?.followUp, feedback)
        assert.ok(revisedInput?.inputContext.some(block => block.kind === 'plan' && block.text.includes(preview.body.specification.summary)))
        await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now()-interval '1 second' WHERE id=$1`, [revised.id, plans.rows[0].sessionId])
        await persistRunCompletion(ownerId, revised.id, { stopReason: 'submitted', report: {
          summary: 'Implement the approved change and test the signed-out case.', filesChanged: [], verify: { status: 'not_run' },
          openQuestions: [], nextStep: 'Approve this revised plan.',
        } })
        await runtime.reconcile.run(ownerId, revised.id)
        const fresh = await readPreview()
        assert.equal(fresh.body.threadId, threadId)
        assert.deepEqual(fresh.body.specification.previousRevision, {
          feedback, plan: { title: null, summary: preview.body.specification.summary, sections: [], criteria: [] },
        })
        assert.deepEqual(await readPreview(randomUUID()), { status: 404, body: { error: 'factoryNotFound' } })
        await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [plan.id])
        assert.equal((await readPreview()).body.specification.previousRevision, undefined)
        await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1', [plan.id])
        assert.equal(fresh.body.specification.runId, revised.id)
        assert.notEqual(fresh.body.specification.digest, original.specificationDigest)
        assert.equal((await decide('approve_spec', { ...original, eventId: randomUUID() })).status, 409)
        const current = { taskId: task.id, revision: fresh.body.revision }
        assert.equal((await decide('approve_spec', { ...original, binding: current, eventId: randomUUID() })).status, 409)
        const latestFeedback = 'Also check the empty workspace.'
        const again = await decide('revise_spec', { binding: current, eventId: randomUUID(),
          specificationDigest: fresh.body.specification.digest, runId: revised.id, feedback: latestFeedback })
        assert.equal(again.status, 200, JSON.stringify(again.body))
        const { rows: [latestPlan] } = await pool.query(`UPDATE agent_runs SET status='running',"sessionId"=$2,"startedAt"=now()-interval '1 second'
          WHERE "continuesRunId"=$1 AND thread_id=$3 AND kind='plan' RETURNING id`, [revised.id, plans.rows[0].sessionId, threadId])
        assert.ok(latestPlan)
        await persistRunCompletion(ownerId, latestPlan.id, { stopReason: 'submitted', report: {
          summary: 'Check signed-out visitors and empty workspaces.', filesChanged: [], verify: { status: 'not_run' },
          openQuestions: [], nextStep: 'Approve the updated plan.',
        } })
        await runtime.reconcile.run(ownerId, latestPlan.id)
        const latest = await readPreview()
        assert.equal(latest.body.threadId, threadId)
        assert.deepEqual(latest.body.specification.previousRevision, {
          feedback: latestFeedback, plan: { title: null, summary: fresh.body.specification.summary, sections: [], criteria: [] },
        })
        const binding = { taskId: task.id, revision: latest.body.revision }
        assert.equal((await decide('approve_spec', { specificationDigest: fresh.body.specification.digest, binding, eventId: randomUUID() })).status, 409)
        const result = await decide('approve_spec', { specificationDigest: latest.body.specification.digest, binding, eventId: randomUUID() })
        assert.equal(result.status, 200, JSON.stringify(result.body))
        assert.equal((await readPreview()).body.specification, undefined)
        const { rows: [implementation] } = await pool.query(`SELECT r.* FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id
          WHERE a."taskId"=$1 AND a.stage='execute'`, [task.id])
        assert.partialDeepStrictEqual(implementation, { kind: 'implement', deviceId, continuesRunId: null, retryOf: null, sessionId: null,
          agentDefinition: { harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'low' } } })
        await assertApprovedThread(pool, scope, plan, implementation)
        const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
        const sibling = await readOwnedThread(pool, { ...scope, runId: siblingId })
        assert.notEqual(sibling?.threadId, threadId)
        assert.deepEqual(sibling?.attempts.map(attempt => attempt.runId), [siblingId])
      } finally {
        await relayForeman(device, { action: 'configure', model: null })
      }
    })
    await t.test('MCP uses the pending planner on the requested computer, then the implementer for a fresh task', async () => {
      const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
      const { withMcpWorkspace } = await import('../lib/mcp/workspace')
      const { dispatchRun } = await import('../lib/mcp/actions')
      const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
      const assigned = await new AgentProfileStore(pool).create(scope, {
        name: 'Writer', description: 'Draft reports', instructions: 'Describe the evidence.', skills: [],
      }, undefined, undefined, route)
      await pool.query('UPDATE bots SET "defaultProfileId"=$2 WHERE id=$1', [botId, assigned.id])
      const auth = { token: 'fixture', clientId: 'mcp', scopes: [], extra: { userId: ownerId, workspaceId } }
      const request = (issueId: string, agentId: string) => withMcpWorkspace(auth, workspaceId, id =>
        dispatchRun(id, { issueId, agentId, repo, requestKey: randomUUID() }))
      const routeTask = async (missingPermissions: string[]) => {
        const issueId = await seedIssue(pool, ownerId, workspaceId)
        const sourceEventId = randomUUID()
        await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload,"deliveredAt")
          VALUES($1,$2,$3,$4,'user_message',$5,$6,now())`, [sourceEventId, ownerId, botId, issueId, sourceEventId,
          { text: 'Plan this change.', taskDestination: { kind: 'device', deviceId } }])
        return (await factoryRuntimeForBot(botId).store.route(ownerId, {
          issueId, sourceEventId, eventId: randomUUID(), needsSpec: true, missingPermissions, rationale: 'Plan first.',
        })).task
      }
      const waiting = await routeTask(['Confirm repository access.'])
      assert.equal(waiting.stage, 'clarify')
      assert.deepEqual(await request(waiting.issueId, agentId), { error: 'factoryTransition' })
      assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [waiting.issueId])).rowCount, 0)
      const task = await routeTask([])
      const { issueId } = task
      assert.equal(task.stage, 'spec')
      const { deviceId: otherDevice, agentId: otherAgent } = await seedFactoryDevice(pool, ownerId, workspaceId)
      assert.notEqual(otherDevice, deviceId)
      assert.partialDeepStrictEqual(await request(issueId, otherAgent), { error: 'runInvalid', params: { reason: 'taskDestinationMismatch' } })
      const planned = await request(issueId, agentId)
      assert.ok('runId' in planned, JSON.stringify(planned))
      const { rows } = await pool.query(`SELECT r."agentId",r."deviceId",r.source,r.origin,r.kind,a.stage,a.id
        FROM agent_runs r JOIN factory_attempts a ON a."runId"=r.id WHERE r."issueId"=$1 AND r."userId"=$2`, [issueId, ownerId])
      assert.deepEqual(rows, [{ agentId: claude.agentId, deviceId, source: 'mcp', origin: 'api', kind: 'plan', stage: 'spec', id: task.attemptId }])
      assert.partialDeepStrictEqual(await runDefinition(planned.runId), {
        harness: 'claude_code', model: claude.model, modelDispatch: { effort: 'high' }, pinnedDeviceId: deviceId,
        agentProfile: { profileId: 'default' },
      })
      const fresh = await request(await seedIssue(pool, ownerId, workspaceId), claude.agentId)
      assert.ok('runId' in fresh, JSON.stringify(fresh))
      assert.partialDeepStrictEqual(await runDefinition(fresh.runId), {
        harness: 'codex', model: 'gpt-5', modelDispatch: { effort: 'high' }, pinnedDeviceId: deviceId,
        agentProfile: { profileId: assigned.id },
      })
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
  await t.test('a device planner retry cannot switch subscriptions when the same model remains available', async () => {
    const { seedAllowedModel } = await import('./support/allowed-model')
    const { factoryRuntimeForBot } = await import('../lib/factory/runtime')
    const { factoryBinding } = await import('../lib/factory/contract')
    const { store, reconcile } = factoryRuntimeForBot(botId)
    const { connectionId: original } = await seedAllowedModel(pool, ownerId, { workspaceId })
    const planner = (connectionId: string) => writeTransaction(pool, tx => saveWorkerRoute(tx, scope, 'planner', {
      ...route, effort: connectionId === account.id ? 'high' : null, source: { kind: 'subscription', connectionId },
    }))
    const startPlan = async () => {
      const turn = await admit()
      const intake = await (await turn.invoke('intake_factory_request', turn.intake)).json()
      assert.ok(intake.output?.binding, JSON.stringify(intake))
      const result = await (await turn.invoke(call.name, request(intake.output.binding))).json()
      assert.ok(result.output?.runId, JSON.stringify(result))
      return result.output
    }
    const checkAccount = async (runId: string, connectionId: string) => {
      const definition = await runDefinition(runId)
      assert.deepEqual(definition.modelDispatch.entry.source, { kind: 'subscription', connectionId })
      const { rows } = await pool.query('SELECT "connectionId" FROM byos_bindings WHERE id=$1', [definition.subscription.bindingId])
      assert.deepEqual(rows, [{ connectionId }])
    }
    for (const started of [true, false]) {
      // Separate tasks keep the unstarted case free of any earlier native session.
      await planner(original)
      const { binding, runId } = await startPlan()
      await checkAccount(runId, original)
      await pool.query(`UPDATE agent_runs SET status='failed',"finishedAt"=now(),"sessionId"=$2,
        "startedAt"=CASE WHEN $2::text IS NOT NULL THEN now() END WHERE id=$1`, [runId, started ? randomUUID() : null])
      await reconcile.run(ownerId, runId)
      const { task } = await store.read(ownerId, binding.taskId)
      assert.equal(task.status, 'failed')
      const { result } = await store.retry(ownerId, factoryBinding(task), randomUUID(), 'Retry the same plan.')
      assert.equal(result.task.stage, 'spec')
      assert.equal(result.task.status, 'pending')
      const input = request(factoryBinding(result.task))
      await planner(account.id)
      if (started) await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [original])
      const retry = await admit()
      const before = await count()
      const refused = await (await retry.invoke(call.name, input)).json()
      assert.equal(refused.output?.error, 'agentProfileModelUnavailable', JSON.stringify(refused))
      assert.deepEqual(await count(), before)
      assert.equal((await retry.receipt()).botDelegation, undefined)
      if (started) await pool.query('UPDATE byos_connections SET paused=false WHERE id=$1', [original])
      await planner(original)
      const restored = await (await retry.invoke(call.name, input)).json()
      assert.ok(restored.output?.runId, JSON.stringify(restored))
      assert.notEqual(restored.output.runId, runId)
      await checkAccount(restored.output.runId, original)
      const replay = await (await retry.invoke(call.name, input)).json()
      assert.partialDeepStrictEqual(replay.output, { runId: restored.output.runId, replayed: true })
    }
    await planner(account.id)
    await checkAccount((await startPlan()).runId, account.id)
  })
  await t.test('mixed Cloud and local Device Bots keep Cloud Web delegation working while blocking local-device Bot spoofs', async t => {
    const { seedIssue } = await import('./support/workspace-admin-db')
    const { pairForeman } = await import('./support/native-thread')
    const { relayForeman } = await import('../lib/threads/device-relay')
    const { saveDeviceModel } = await import('../lib/tenant-data/device-turns')
    const { startFactoryThreadWithAttempt } = await import('../lib/threads/foreman-intake')
    const { deviceModelMenu } = await import('../lib/threads/device-models')
    const { admitHostedBotMessage, lockBotChat } = await import('../lib/threads/foreman-home')
    const { recordPersonalSubmission } = await import('../lib/coordinator/record-submission')
    const { db } = await import('../lib/db')

    const deviceBotId = await seedBoundBot(pool, workspaceId, ownerId, { name: 'Local Device Bot' })
    const deviceScope = { ownerId, workspaceId, botId: deviceBotId, surface: 'web' as const }
    const deviceSessionId = 'wrun_' + randomUUID()
    await registerSession(deviceScope, deviceSessionId)

    // Admit a Cloud Bot Web turn BEFORE pairing the local device Foreman on the account.
    const cloudTurn = await admit()
    const cloudIssueId = await seedIssue(pool, ownerId, workspaceId)

    // Pair an enabled local device Foreman on the same owner account AND bind deviceBotId to it.
    const deviceActor = await pairForeman(ownerId, deviceId, 'device-eve')
    t.after(async () => {
      await pool.query('DELETE FROM bot_device_models WHERE owner_id=$1 AND bot_id=$2', [ownerId, deviceBotId])
      await relayForeman(deviceActor, { action: 'configure', model: null })
    })
    await saveDeviceModel(pool, { ownerId, workspaceId }, deviceBotId, deviceId, 'device-eve')

    // 1. Cloud Bot (not in bot_device_models, hosted turn with execution_device_id IS NULL) MUST delegate cleanly on Web even while device_foremen is active on the account!
    const cloudIntake = await cloudTurn.invoke('intake_factory_request', { ...cloudTurn.intake, needsSpec: false })
    const cloudIntakeBody = await cloudIntake.json()
    assert.equal(cloudIntake.status, 200, JSON.stringify(cloudIntakeBody))
    assert.ok(cloudIntakeBody.output?.binding, JSON.stringify(cloudIntakeBody))
    await withAuthorizedBotTool(scope, {
      sessionId, turnId: cloudTurn.turnId, sourceEventId: cloudTurn.eventId,
      name: 'dispatch_run', input: { issueId: cloudIssueId },
    }, async () => {
      await writeTransaction(pool, tx => assertBotWorkerDelegation(tx, ownerId, botId, cloudIssueId, 'execute'))
    })

    // 2. Local-device-bound Bot (bound in bot_device_models AND admitted on device) spoofed via Web eve_sessions MUST fail closed with factorySourceMismatch!
    const localModel = (await deviceModelMenu({ ownerId, workspaceId }, deviceBotId))!.current.id
    const localTurn = await startFactoryThreadWithAttempt({ ownerId, workspaceId }, {
      expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId: randomUUID(),
      botId: deviceBotId, surface: 'bot', message: 'Run on local device', foremanModel: { id: localModel },
    })
    const spoofTurnId = randomUUID()
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)',
      [deviceSessionId, spoofTurnId, localTurn.attemptId])
    const spoofIssueId = await seedIssue(pool, ownerId, workspaceId)
    await assert.rejects(
      withAuthorizedBotTool(deviceScope, {
        sessionId: deviceSessionId, turnId: spoofTurnId, sourceEventId: localTurn.attemptId,
        name: 'dispatch_run', input: { issueId: spoofIssueId },
      }, async () => undefined),
      { code: 'factorySourceMismatch' },
    )

    // 3. Even if bot_device_models were removed, a turn admitted with execution_device_id IS NOT NULL MUST still fail closed on Web!
    await pool.query('DELETE FROM bot_device_models WHERE owner_id=$1 AND bot_id=$2', [ownerId, deviceBotId])
    await assert.rejects(
      withAuthorizedBotTool(deviceScope, {
        sessionId: deviceSessionId, turnId: spoofTurnId, sourceEventId: localTurn.attemptId,
        name: 'dispatch_run', input: { issueId: spoofIssueId },
      }, async () => undefined),
      { code: 'factorySourceMismatch' },
    )

    // 4. Conversely, if bot_device_models binds a Bot even after device_foremen is unconfigured (offline/removed device), a Web session MUST still fail closed!
    await saveDeviceModel(pool, { ownerId, workspaceId }, deviceBotId, deviceId, 'device-eve')
    await relayForeman(deviceActor, { action: 'configure', model: null })
    const hostedEventId = await db.transaction(async tx => {
      await lockBotChat(tx, { ownerId, botId: deviceBotId })
      const rec = await recordPersonalSubmission(tx, ownerId, 'Spoof after device removal', { botId: deviceBotId, submissionId: randomUUID() }, async () => {})
      await admitHostedBotMessage(tx, { ownerId, workspaceId, botId: deviceBotId }, rec.eventId, undefined, { message: 'Spoof after device removal', sessionId: deviceSessionId })
      return rec.eventId
    })
    const spoofTurnId2 = randomUUID()
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)',
      [deviceSessionId, spoofTurnId2, hostedEventId])
    await assert.rejects(
      withAuthorizedBotTool(deviceScope, {
        sessionId: deviceSessionId, turnId: spoofTurnId2, sourceEventId: hostedEventId,
        name: 'dispatch_run', input: { issueId: spoofIssueId },
      }, async () => undefined),
      { code: 'factorySourceMismatch' },
    )
  })
})
