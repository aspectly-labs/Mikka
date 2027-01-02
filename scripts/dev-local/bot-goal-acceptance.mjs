import { setupLocalAccount } from './setup.mjs'
import { accountRpc, createAccountBot } from '../acceptance/rpc-actions.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { observeEveSession, submitEveMessage } from '../acceptance/eve-session.mjs'

export async function verifyBotGoal({ runtime, account, json, query, until, signal, progress, runId }) {
  const item = 'item13-bot-goal'
  const named = await createAccountBot(account, { name: `Goal Bot ${runId.slice(0, 8)}`, color: 'vert', shape: 'cercle' }, signal)
  await setupLocalAccount(runtime, account, signal)
  for (const bot of [null, named.id]) {
    const menu = await accountRpc(account, 'execution-settings.getBotModelMenu', [bot], signal)
    assert.ok(menu.current?.available && menu.current.modelId)
  }
  const goalUrl = '/api/agents/eve/v1/mikka/goals'
  const read = botId => json(goalUrl + (botId ? '?botId=' + botId : ''))
  const control = (target, botId, kind, operationId = randomUUID()) => account.request(
    goalUrl + '/' + target.sessionId + (botId ? '?botId=' + botId : ''), {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ kind, goalId: target.goal.id, generation: target.goal.generation, operationId }),
    },
  )
  const runGoal = (botId, variant) => submitEveMessage(account, botId, `/goal Bot Goal acceptance ${runId}:${variant}`, randomUUID(), {
    expectedOwnerId: account.userId,
  })
  const current = (botId, status) => until(async () => {
    const record = await read(botId)
    return record.goal?.status === status ? record : null
  })
  const turns = target => query(
    'SELECT turn_id,generation,outcome,result FROM eve_bot_goal_turns WHERE session_id=$1 AND goal_id=$2 ORDER BY created_at,turn_id',
    [target.sessionId, target.goal.id],
  )
  // The test-account transport buffers the response body. Read finite native snapshots while the turn waits.
  const observer = { request: (path, init, timeout) => account.request(path + '&follow=false', init, timeout) }
  const question = (sessionId, variant) => until(async () => {
    let asked
    await observeEveSession(observer, named.id, { sessionId, timeoutMs: 30_000,
      onEvent(event) {
        if (event.type !== 'interaction.opened' || event.data.request.prompt !== `Goal question ${runId}:${variant}`) return false
        asked = event.data
        return true
      },
    })
    return asked
  })
  const planOperation = randomUUID()
  const planText = `/plan Bot plan acceptance ${runId}:receipt`
  const sendPlan = () => submitEveMessage(account, named.id, planText, planOperation, { expectedOwnerId: account.userId })
  const originalPlan = await sendPlan()
  const planOutcome = await until(async () => {
    let outcome
    await observeEveSession(observer, named.id, { sessionId: originalPlan.sessionId, timeoutMs: 30_000,
      onEvent(event) {
        if (event.type !== 'delivery.settled' || event.data.deliveryId !== originalPlan.deliveryId) return false
        outcome = event.data.outcome
        return true
      },
    })
    return outcome
  })
  assert.equal(planOutcome, 'handled')
  const [first, second] = await Promise.all([runGoal(null, 'default'), runGoal(named.id, 'named')])
  assert.notEqual(first.sessionId, second.sessionId)
  assert.equal(second.sessionId, originalPlan.sessionId)
  const [defaultGoal, namedGoal] = await Promise.all([current(null, 'complete'), current(named.id, 'active')])
  assert.equal(defaultGoal.sessionId, first.sessionId)
  assert.equal(namedGoal.sessionId, second.sessionId)
  assert.notEqual(defaultGoal.goal.id, namedGoal.goal.id)
  const completed = await turns(defaultGoal)
  assert.deepEqual(completed.map(row => [row.outcome, row.result]), [['completed', null], ['completed', 'complete']])
  assert.equal((await control(defaultGoal, named.id, 'clear')).status, 404)

  await question(second.sessionId, 'named')
  const replayedPlan = await sendPlan()
  assert.equal(replayedPlan.sessionId, originalPlan.sessionId)
  assert.equal(replayedPlan.deliveryId, originalPlan.deliveryId)
  await assert.rejects(
    submitEveMessage(account, named.id, '/plan Inspect the active Goal fixture', randomUUID(), {
      expectedOwnerId: account.userId,
    }),
    { httpStatus: 409, serverCode: 'threadDeliveryUnavailable' },
  )
  const pauseId = randomUUID()
  assert.equal((await control(namedGoal, named.id, 'pause', pauseId)).status, 200)
  const paused = await current(named.id, 'paused')
  assert.equal(paused.goal.generation, namedGoal.goal.generation)
  assert.equal((await turns(paused))[0].outcome, 'cancelled')
  const resumeId = randomUUID()
  const firstResume = await control(paused, named.id, 'resume', resumeId)
  assert.equal(firstResume.status, 200)
  await firstResume.body?.cancel()
  assert.equal((await control(paused, named.id, 'resume', resumeId)).status, 200)
  const completedNamed = await current(named.id, 'complete')
  assert.equal(completedNamed.sessionId, second.sessionId)
  assert.equal(completedNamed.goal.generation, paused.goal.generation + 1)
  assert.equal((await control(paused, named.id, 'clear')).status, 409)
  assert.equal((await control(namedGoal, named.id, 'pause', pauseId)).status, 200)
  assert.equal((await current(named.id, 'complete')).goal.generation, completedNamed.goal.generation)
  assert.deepEqual((await turns(completedNamed)).map(row => [row.generation, row.outcome]), [[1, 'cancelled'], [2, 'completed']])

  for (const [botId, target, label] of [[null, defaultGoal, 'default'], [named.id, completedNamed, 'named']]) {
    const [row] = await query(
      `SELECT id FROM coordinator_messages WHERE "userId"=$1 AND message->>'role'='assistant'
       AND message->>'mikkaStreamId' LIKE $2 AND message::text LIKE $3`,
      [account.userId, `eve:${target.sessionId}:%`, `%Goal evidence ${runId}:${label}%`],
    )
    assert.ok(row, 'Completion evidence must be present in the durable reply')
    assert.equal((await control(target, botId, 'clear')).status, 200)
    assert.equal((await read(botId)).goal, null)
  }

  const answering = await runGoal(named.id, 'answer')
  assert.equal(answering.sessionId, second.sessionId)
  const asked = await question(answering.sessionId, 'answer')
  const waiting = await current(named.id, 'active')
  const [unansweredTurn] = await turns(waiting)
  const option = asked.request.options.find(entry => entry.label === 'Use the original thread')
  assert.ok(option)
  const answer = await account.request(`/api/agents/eve/v1/session/${answering.sessionId}?botId=${named.id}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ answers: [{ interactionId: asked.interactionId, optionId: option.id }] }),
  })
  assert.equal(answer.status, 202)
  await answer.body?.cancel()
  const answered = await current(named.id, 'complete')
  assert.equal(answered.sessionId, waiting.sessionId)
  assert.equal(answered.goal.id, waiting.goal.id)
  assert.equal(answered.goal.generation, waiting.goal.generation)
  assert.deepEqual(await turns(answered), [
    { ...unansweredTurn, outcome: 'completed', result: 'complete' },
  ])
  assert.equal((await control(answered, named.id, 'clear')).status, 200)
  await progress(item, 'answered-in-original-turn', `${answering.sessionId}:${unansweredTurn.turn_id}`)

  const noTools = await runGoal(named.id, 'no-tool')
  const stoppedAutomatically = await current(named.id, 'paused')
  assert.equal(stoppedAutomatically.sessionId, noTools.sessionId)
  const outcomes = async target => (await turns(target)).map(row => [row.generation, row.outcome, row.result])
  const noToolTurns = [[1, 'completed', null], [1, 'completed', null]]
  assert.deepEqual(await outcomes(stoppedAutomatically), noToolTurns)
  assert.equal((await control(stoppedAutomatically, named.id, 'resume')).status, 200)
  const finished = await current(named.id, 'complete')
  assert.equal(finished.sessionId, noTools.sessionId)
  assert.deepEqual(await outcomes(finished), [...noToolTurns, [2, 'completed', 'complete']])
  assert.equal((await control(finished, named.id, 'clear')).status, 200)
  await progress(item, 'no-tool-continuation-pauses', noTools.sessionId)
  await progress(item, 'native-sessions', `default=${first.sessionId} named=${second.sessionId}`)
}
