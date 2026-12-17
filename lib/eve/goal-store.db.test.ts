import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const isolated = disposableDatabase() && process.env.E2E_DATABASE_URL === process.env.MIKKA_DATABASE_URL &&
  process.env.E2E_DATABASE_URL === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !isolated) throw new Error('Eve Goal tests require matching isolated loopback _e2e databases')

test('Bot Goals bind native deliveries, independent Bots, and exact operation replays', { skip: !isolated }, async t => {
  const { db, pool } = await import('../db')
  const { admitEveGoalTurn, pauseUnclaimedEveGoal, readEveBotGoal, readEveGoalRetryControl, recordEveGoalControl, recordEveGoalResult,
    settleEveGoalTurn } = await import('./goal-store')
  const { registerSession } = await import('./scope')
  const { pendingEveDeliveryEvents } = await import('../coordinator/store')
  const { acceptEveMessage, commitEveIngress, deliverEveEvent, markEventAccepted } = await import('./submission')
  const ownerId = 'eve-goal-' + randomUUID()
  const heirId = 'eve-heir-' + randomUUID()
  const workspaceId = randomUUID()
  const scope = { ownerId, workspaceId, botId: randomUUID(), surface: 'web' as const }
  const secondScope = { ...scope, botId: randomUUID() }
  const sessionId = 'session_' + randomUUID()
  const secondSessionId = 'session_' + randomUUID()
  const submission = (operationId: string) => new Request('https://mikka.example.invalid/eve/v1/session', {
    method: 'POST', headers: { 'x-mikka-submission-id': operationId },
  })
  try {
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES($1,'Goal fixture',$2,true,now(),now())`, [ownerId, ownerId + '@example.invalid'])
    await pool.query('INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,\'Goal fixture\')', [workspaceId, ownerId])
    await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)
      VALUES($1,$2,'Goal fixture',$3,'admin')`, [workspaceId, ownerId, ownerId + '@example.invalid'])
    const environment = await (await import('../bot-environment')).defaultBotEnvironment(ownerId,workspaceId)
    for (const botId of [scope.botId, secondScope.botId]) {
      await pool.query(`INSERT INTO bots(id,"ownerId","workspaceId",name,"environmentId") VALUES($1,$2,$3,$4,$5)`, [botId, ownerId, workspaceId, 'Goal fixture ' + botId,environment])
    }
    await Promise.all([registerSession(scope, sessionId), registerSession(secondScope, secondSessionId)])
    const firstOperation = randomUUID()
    const first = () => acceptEveMessage(scope, '/goal Verify scoped fixtures', {outcome:'answer'}, submission(firstOperation),
      undefined, sessionId, async () => true)
    const plan = (operationId: string, bot = scope, targetSession = sessionId) =>
      acceptEveMessage(bot, '/plan Inspect the fixtures', {}, submission(operationId), undefined, targetSession)
    await t.test('a scoped native session is required and empty or steering Goal is refused', async () => {
      await assert.rejects(acceptEveMessage(scope, '/goal', {}, submission(randomUUID()), undefined, sessionId,
        async () => true), /messageRequired/)
      await assert.rejects(acceptEveMessage(scope, '/goal Verify', {}, submission(randomUUID()), undefined, sessionId,
        async () => false), /validationGeneric/)
      await assert.rejects(acceptEveMessage(scope, '/goal Verify', {}, submission(randomUUID()), 'steer', sessionId,
        async () => true), /validationGeneric/)
      await assert.rejects(acceptEveMessage(scope, '/goal Deliver a code change', {outcome:'pull_request'},
        submission(randomUUID()),undefined,sessionId,async () => true),/threadDeliveryUnavailable/)
      assert.equal(await readEveBotGoal(db, scope, sessionId), null)
    })
    const priorPlanOperation = randomUUID()
    const priorPlan = await plan(priorPlanOperation)
    const acceptedPlanOperation = randomUUID()
    const acceptedPlanRequest = submission(acceptedPlanOperation)
    const acceptedPlan = await acceptEveMessage(scope, '/plan Inspect the fixtures', {}, acceptedPlanRequest,
      undefined, sessionId)
    const acceptedDeliveryId = randomUUID()
    await markEventAccepted(scope, acceptedPlan.eventId)
    await commitEveIngress(acceptedPlanRequest, sessionId, Response.json({
      ok: true, sessionId, deliveryId: acceptedDeliveryId,
    }, { status: 202 }))
    await markEventAccepted(scope, acceptedPlan.eventId, { sessionId, deliveryId: randomUUID() })
    const stalePlan = await plan(randomUUID())
    const initial = await first()
    const factory = async (botId = scope.botId) => (await pool.query(
      `SELECT t.id,t.thread_id,t."issueId",t.status,a.status AS "attemptStatus",t.reason,h.kind FROM factory_tasks t
        JOIN factory_attempts a ON a.id=t."attemptId" JOIN threads h ON h.id=t.thread_id
        WHERE t."botId"=$1 AND t.route->>'origin'='eve'`,[botId])).rows
    const admittedFactory = (await factory())[0]
    assert.deepEqual([admittedFactory.issueId,admittedFactory.status,admittedFactory.attemptStatus,admittedFactory.kind],
      [null,'pending','pending','bot_home'])
    await t.test('only a native Plan receipt can be replayed while this Bot is starting a Goal', async () => {
      await assert.rejects(plan(randomUUID()), /threadDeliveryUnavailable/)
      await assert.rejects(plan(priorPlanOperation), /threadDeliveryUnavailable/)
      assert.equal((await plan(acceptedPlanOperation)).planReceipt?.deliveryId, acceptedDeliveryId)
      const native = {
        id: sessionId, send() { assert.fail('Plan recovery must not send during an active Goal') },
      } as unknown as Parameters<typeof deliverEveEvent>[1]
      assert.equal((await deliverEveEvent(scope, native, priorPlan.eventId)).deferred, true)
      const pending = (await pool.query('SELECT "deliveredAt","nextWakeAt" > now() AS deferred FROM coordinator_events WHERE id=$1', [priorPlan.eventId])).rows[0]
      assert.deepEqual(pending, { deliveredAt: null, deferred: true })
      const ordinary = await acceptEveMessage(scope, 'Send the progress update', {}, submission(randomUUID()), undefined, sessionId)
      assert.equal((await factory()).length,1,'Ordinary Eve text does not create a second Factory task.')
      const outbox = await pendingEveDeliveryEvents(scope.ownerId, scope.botId)
      assert.ok(outbox.some(event => event.id === ordinary.eventId))
      assert.ok(outbox.every(event => event.id !== priorPlan.eventId))
      assert.equal((await deliverEveEvent(scope, native, acceptedPlan.eventId)).deliveryId, acceptedDeliveryId)
      assert.equal((await plan(randomUUID(), secondScope, secondSessionId)).planMode, true)
    })
    const second =
      await acceptEveMessage(secondScope, '/goal Review the other fixture', {}, submission(randomUUID()),
        undefined, secondSessionId, async () => true)
    await t.test('a stored Plan operation cannot attach to a replacement native session', async () => {
      const replacementSessionId = 'session_' + randomUUID()
      await registerSession(scope, replacementSessionId)
      await assert.rejects(plan(acceptedPlanOperation, scope, replacementSessionId), /submissionConflict/)
      const replacement = {
        id: replacementSessionId, send() { assert.fail('the operation is bound to its original session') },
      } as unknown as Parameters<typeof deliverEveEvent>[1]
      assert.equal((await deliverEveEvent(scope, replacement, stalePlan.eventId)).deliveryId, '')
      await markEventAccepted(scope, stalePlan.eventId, { sessionId, deliveryId: randomUUID() })
      const failed = (await pool.query(`SELECT message FROM coordinator_messages
        WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`, [scope.ownerId, scope.botId, stalePlan.eventId])).rows
      assert.equal(failed.length, 1)
      assert.equal(failed[0].message.mikkaFailure, 'threadReplaced')
      assert.equal(failed[0].message.mikkaEveAccepted, undefined)
    })
    const authority = initial.goalStart
    const secondAuthority = second.goalStart
    assert.ok(authority && secondAuthority)
    const bindings = { sessionId, turnId: 'turn_0', deliveryId: 'delivery-0', authority }
    await t.test('independent Bots can start without aliasing either operation or session', async () => {
      assert.notEqual(authority.goalId, secondAuthority.goalId)
      assert.equal((await first()).goalStart?.goalId, authority.goalId)
      await assert.rejects(acceptEveMessage(scope,'/goal Verify scoped fixtures',{},submission(firstOperation),
        undefined,sessionId,async () => true),/submissionConflict/)
      assert.equal(await readEveBotGoal(db, secondScope, sessionId), null)
      assert.equal(await admitEveGoalTurn(secondScope, bindings), null)
      const [firstTurn, secondTurn] = await Promise.all([
        admitEveGoalTurn(scope, bindings),
        admitEveGoalTurn(secondScope, { ...bindings, sessionId: secondSessionId, authority: secondAuthority }),
      ])
      assert.equal(firstTurn?.status, 'active')
      assert.equal((await factory())[0]?.status,'running')
      assert.equal((await factory()).length,1)
      assert.notEqual((await factory(secondScope.botId))[0]?.thread_id,admittedFactory.thread_id)
      assert.equal(secondTurn?.status, 'active')
      await assert.rejects(plan(randomUUID()), /threadDeliveryUnavailable/)
      assert.equal((await admitEveGoalTurn(scope, bindings))?.id, authority.goalId)
      assert.equal(await admitEveGoalTurn(scope, { ...bindings, deliveryId: 'another-delivery' }), null)
    })
    const continuation = await settleEveGoalTurn(scope, { sessionId, turnId: 'turn_0', outcome: 'completed' })
    assert.ok(continuation)
    await t.test('a replay can recover its continuation decision and a human foreground turn can stop it', async () => {
      assert.deepEqual(await settleEveGoalTurn(scope, { sessionId, turnId: 'turn_0', outcome: 'completed' }), continuation)
      await pauseUnclaimedEveGoal(scope, sessionId, { id: authority.goalId, generation: authority.generation })
      assert.equal(await admitEveGoalTurn(scope, { ...bindings, turnId: 'turn_1', deliveryId: 'delivery-1', authority: continuation }), null)
      assert.equal((await readEveBotGoal(db, secondScope, secondSessionId))?.status, 'active')
      assert.equal((await plan(randomUUID())).planMode, true)
      const native = {
        id: sessionId,
        async send(_message: unknown, options: { idempotencyKey: string }) {
          assert.equal(options.idempotencyKey, priorPlanOperation)
          return { sessionId, deliveryId: 'recovered-plan-delivery' }
        },
      } as unknown as Parameters<typeof deliverEveEvent>[1]
      assert.equal((await deliverEveEvent(scope, native, priorPlan.eventId)).deliveryId, 'recovered-plan-delivery')
      assert.equal((await plan(priorPlanOperation)).planReceipt?.deliveryId, 'recovered-plan-delivery')
    })
    const resumeInput = { sessionId, goalId: authority.goalId, generation: 1, operationId: randomUUID(), kind: 'resume' as const }
    const resumed = await recordEveGoalControl(scope, resumeInput)
    assert.ok(resumed.resume)
    assert.equal(resumed.resume.generation, 2)
    const retry = await readEveGoalRetryControl(db, scope, sessionId, resumed.goal)
    assert.deepEqual(retry, {
      goalId: authority.goalId, generation: 1, operationId: resumeInput.operationId, kind: 'resume',
    })
    assert.ok(retry)
    assert.deepEqual((await recordEveGoalControl(scope, { sessionId, ...retry })).resume, resumed.resume)
    const resumedTurn = await admitEveGoalTurn(scope, { ...bindings, turnId: 'turn_2', deliveryId: 'delivery-2', authority: resumed.resume })
    assert.equal(resumedTurn?.status, 'active')
    assert.equal(await readEveGoalRetryControl(db, scope, sessionId, resumedTurn), undefined)
    await assert.rejects(recordEveGoalControl(scope, { ...resumeInput, operationId: randomUUID(), kind: 'pause' }), /submissionConflict/)
    await t.test('only the admitted active generation can submit durable completion evidence', async () => {
      const result = { sessionId, turnId: 'turn_2', goalId: authority.goalId, generation: 2, callId: 'call-2', result: 'complete' as const }
      assert.equal(await recordEveGoalResult(scope, { ...result, generation: 1 }), false)
      assert.equal(await recordEveGoalResult(scope, result), true)
      assert.equal(await recordEveGoalResult(scope, result), true)
      assert.equal((await readEveBotGoal(db, scope, sessionId))?.status, 'active')
      const next = await settleEveGoalTurn(scope, { sessionId, turnId: 'turn_2', outcome: 'completed', resultCallId: 'different-call' })
      assert.ok(next)
      await admitEveGoalTurn(scope, { ...bindings, turnId: 'turn_3', deliveryId: 'delivery-3', authority: next })
      const verified = { ...result, turnId: 'turn_3', callId: 'call-3' }
      assert.equal(await recordEveGoalResult(scope, verified), true)
      const { finishEveTurn } = await import('./settlement')
      const { eveStreamId } = await import('./stream-id')
      await finishEveTurn(scope,{sessionId,turnId:'turn_3',outcome:'completed',messages:[{
        role:'assistant',mikkaStreamId:eveStreamId(sessionId,'turn_3'),content:[{type:'text',text:'The two fixtures agree.'}],
      }]})
      assert.equal(await settleEveGoalTurn(scope, { sessionId, turnId: 'turn_3', outcome: 'completed', resultCallId: verified.callId }), null)
      assert.equal((await readEveBotGoal(db, scope, sessionId))?.status, 'complete')
      assert.equal((await factory())[0]?.status,'passed')
      assert.equal((await factory())[0]?.id,admittedFactory.id)
      assert.equal((await factory())[0]?.thread_id,admittedFactory.thread_id)
      assert.match((await factory())[0]?.reason,/No pull request was verified/)
    })
    await t.test('clear and late Start replays cannot restore a completed Goal', async () => {
      const clear = { sessionId, goalId: authority.goalId, generation: 2, operationId: randomUUID(), kind: 'clear' as const }
      assert.equal((await recordEveGoalControl(scope, clear)).goal, null)
      assert.equal((await recordEveGoalControl(scope, clear)).goal, null)
      assert.equal((await first()).goalStart?.goalId, authority.goalId)
      assert.equal(await readEveBotGoal(db, scope, sessionId), null)
      assert.equal(await admitEveGoalTurn(scope, bindings), null)
    })
    await t.test('a tool-free automatic turn stops until the owner resumes', async () => {
      const next = await settleEveGoalTurn(secondScope, { sessionId: secondSessionId, turnId: 'turn_0', outcome: 'completed' })
      assert.ok(next)
      const turn = { sessionId: secondSessionId, turnId: 'turn_1', deliveryId: 'delivery-1', authority: next }
      await admitEveGoalTurn(secondScope, turn)
      assert.equal(await settleEveGoalTurn(secondScope, { ...turn, outcome: 'completed', allowContinuation: false }), null)
      assert.equal((await readEveBotGoal(db, secondScope, secondSessionId))?.status, 'paused')
      assert.equal((await factory(secondScope.botId))[0]?.status,'waiting')
    })
    await t.test('a native completion claim alone cannot pass Factory work', async () => {
      const resumed = await recordEveGoalControl(secondScope,{sessionId:secondSessionId,goalId:secondAuthority.goalId,
        generation:1,operationId:randomUUID(),kind:'resume'})
      assert.ok(resumed.resume)
      const turn = {sessionId:secondSessionId,turnId:'turn_no_receipt',deliveryId:'delivery-no-receipt',authority:resumed.resume}
      await admitEveGoalTurn(secondScope,turn)
      assert.equal(await recordEveGoalResult(secondScope,{sessionId:secondSessionId,turnId:turn.turnId,
        goalId:secondAuthority.goalId,generation:2,callId:'claimed-only',result:'complete'}),true)
      await settleEveGoalTurn(secondScope,{sessionId:secondSessionId,turnId:turn.turnId,outcome:'completed',resultCallId:'claimed-only'})
      assert.equal((await factory(secondScope.botId))[0]?.status,'blocked')
      assert.equal((await readEveBotGoal(db,secondScope,secondSessionId))?.status,'blocked')
      assert.match((await factory(secondScope.botId))[0]?.reason,/without a confirmed Thread response/)
      assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1',[workspaceId])).rowCount,0)
    })
    await t.test('a real response to a Goal without a selected outcome waits for clarification', async () => {
      const resumed = await recordEveGoalControl(secondScope,{sessionId:secondSessionId,goalId:secondAuthority.goalId,
        generation:2,operationId:randomUUID(),kind:'resume'})
      assert.ok(resumed.resume)
      const turnId='turn_waiting_for_outcome'
      await admitEveGoalTurn(secondScope,{sessionId:secondSessionId,turnId,deliveryId:'delivery-actual-response',authority:resumed.resume})
      assert.equal(await recordEveGoalResult(secondScope,{sessionId:secondSessionId,turnId,goalId:secondAuthority.goalId,
        generation:3,callId:'claimed-with-reply',result:'complete'}),true)
      const { finishEveTurn } = await import('./settlement')
      const { eveStreamId } = await import('./stream-id')
      await finishEveTurn(secondScope,{sessionId:secondSessionId,turnId,outcome:'completed',messages:[{
        role:'assistant',mikkaStreamId:eveStreamId(secondSessionId,turnId),content:[{type:'text',text:'Here are the observed results.'}],
      }]})
      await settleEveGoalTurn(secondScope,{sessionId:secondSessionId,turnId,outcome:'completed',resultCallId:'claimed-with-reply'})
      assert.equal((await factory(secondScope.botId))[0]?.status,'waiting')
      assert.match((await factory(secondScope.botId))[0]?.reason,/Confirm the expected deliverable/)
      assert.equal((await readEveBotGoal(db,secondScope,secondSessionId))?.status,'paused')
    })
    await t.test('a transferred Bot admits its new owner separately and keeps the former owner’s work private', async () => {
      const priorGoal = await readEveBotGoal(db,secondScope,secondSessionId)
      assert.ok(priorGoal)
      const [priorWork] = await factory(secondScope.botId)
      assert.ok(priorWork)
      await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
        VALUES($1,'Goal recipient',$2,true,now(),now())`,[heirId,heirId+'@example.invalid'])
      await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)
        VALUES($1,$2,'Goal recipient',$3,'admin')`,[workspaceId,heirId,heirId+'@example.invalid'])
      const { transferBotOwnership } = await import('../bot-access')
      assert.deepEqual(await transferBotOwnership({userId:ownerId,workspaceId},secondScope.botId,heirId),
        {id:secondScope.botId,ownerId:heirId})

      const recipient = { ...secondScope,ownerId:heirId }
      const recipientSession = 'session_' + randomUUID()
      await registerSession(recipient,recipientSession)
      assert.equal(await readEveBotGoal(db,recipient,secondSessionId),null)
      assert.equal((await readEveBotGoal(db,secondScope,secondSessionId))?.id,priorGoal.id)
      const { ensureDirectThreadHome } = await import('../threads/runtime-wiring')
      await assert.rejects(db.transaction(tx=>ensureDirectThreadHome(tx,secondScope)),{code:'interop_not_found'})
      const requestId = randomUUID()
      const start = () => acceptEveMessage(recipient,'/goal Inspect my work',{outcome:'answer'},
        submission(requestId),undefined,recipientSession,async()=>true)
      const accepted = await start()
      assert.equal((await start()).eventId,accepted.eventId)
      const authority = accepted.goalStart
      assert.ok(authority)
      const turnId = 'turn_after_transfer', resultCallId = 'transferred-goal-complete'
      assert.equal((await admitEveGoalTurn(recipient,{sessionId:recipientSession,turnId,deliveryId:'heir-delivery',authority}))?.status,'active')
      assert.equal(await recordEveGoalResult(recipient,{sessionId:recipientSession,turnId,goalId:authority.goalId,
        generation:authority.generation,callId:resultCallId,result:'complete'}),true)
      const { finishEveTurn } = await import('./settlement')
      const { eveStreamId } = await import('./stream-id')
      await finishEveTurn(recipient,{sessionId:recipientSession,turnId,outcome:'completed',messages:[{
        role:'assistant',mikkaStreamId:eveStreamId(recipientSession,turnId),content:[{type:'text',text:'The new owner’s work is complete.'}],
      }]})
      assert.equal(await settleEveGoalTurn(recipient,{sessionId:recipientSession,turnId,outcome:'completed',resultCallId}),null)

      const { rows: homes } = await pool.query(`SELECT id,owner_id FROM threads WHERE bot_id=$1 AND kind='bot_home'`,[secondScope.botId])
      assert.equal(homes.length,2)
      assert.equal(homes.find(row=>row.owner_id===ownerId)?.id,priorWork.thread_id)
      const newHome = homes.find(row=>row.owner_id===heirId)!
      assert.notEqual(newHome.id,priorWork.thread_id)
      const both = await factory(secondScope.botId)
      assert.equal(both.length,2)
      assert.deepEqual(both.find(work=>work.id===priorWork.id),priorWork)
      assert.equal(both.find(work=>work.thread_id===newHome.id)?.issueId,null)
      assert.equal(both.find(work=>work.thread_id===newHome.id)?.status,'passed')
      assert.equal((await readEveBotGoal(db,recipient,recipientSession))?.status,'complete')
    })
  } finally {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [[ownerId,heirId]])
  }
})
