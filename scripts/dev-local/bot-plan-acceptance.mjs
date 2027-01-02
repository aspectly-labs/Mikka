import { setupLocalAccount } from './setup.mjs'
import { accountRpc, createAccountBot } from '../acceptance/rpc-actions.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { observeEveSession, submitEveMessage } from '../acceptance/eve-session.mjs'
import { signInternalEveAuthorization } from '../../lib/eve/host-authorization.mjs'
import { decode, DESKTOP_RPC_VERSION } from '../../lib/desktop-rpc/wire.ts'

export async function verifyBotPlan({ runtime, account, query, until, signal, progress, runId, origin }) {
  const item = 'item12-bot-plan'
  const named = await createAccountBot(account, { name: `Plan Bot ${runId.slice(0, 8)}`, color: 'vert', shape: 'cercle' }, signal)
  await setupLocalAccount(runtime, account, signal)
  for (const bot of [null, named.id]) {
    const menu = await accountRpc(account, 'execution-settings.getBotModelMenu', [bot], signal)
    assert.ok(menu.current?.available && menu.current.modelId)
  }
  const sourceEvent = submission => until(async () => (await query(
    `SELECT e.id, e.payload, s.session_id, s.turn_id FROM coordinator_events e
     JOIN eve_turn_sources s ON s.source_event_id=e.id
     WHERE e."userId"=$1 AND e.payload->>'submissionId'=$2`, [account.userId, submission],
  ))[0])
  const sourceBot = session => until(async () => (await query(
    `SELECT bot_id, workspace_id FROM eve_sessions WHERE session_id=$1 AND owner_id=$2`, [session, account.userId],
  ))[0])
  const endpoint = (record, botId) => `/api/agents/eve/v1/session/${record.sessionId}?botId=${botId}`
  const postNative = (path, body, headers = {}) => account.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
  })
  async function send(bot, scenario, planning = true, context = {}) {
    const id = randomUUID()
    const receipt = await submitEveMessage(account, bot, `${planning ? '/plan ' : ''}Bot plan acceptance ${runId}:${scenario}`, id,
      { ...context, expectedOwnerId: account.userId })
    return { ...receipt, submissionId: id, scenario }
  }
  const receipts = await Promise.all([send(null, 'default'), send(named.id, 'named')])
  const [defaultBot, secondBot] = await Promise.all(receipts.map(receipt => sourceBot(receipt.sessionId)))
  assert.equal(secondBot.bot_id, named.id)
  assert.notEqual(defaultBot.bot_id, secondBot.bot_id)
  assert.notEqual(receipts[0].sessionId, receipts[1].sessionId)

  const bind = scope => ({
    request(path, init = {}, timeout = 30_000) {
      return fetch(`${origin}/mikka${path}`, {
        ...init,
        headers: { ...init.headers, authorization: signInternalEveAuthorization(scope, process.env.BETTER_AUTH_SECRET) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
    },
  })
  const observerFor = bot => bind({ ownerId: account.userId, botId: bot.bot_id, workspaceId: bot.workspace_id, surface: 'web' })
  const browserRpc = async (action, botId) => {
    const response = await postNative('/api/rpc', { version: DESKTOP_RPC_VERSION, action, args: [botId] }, { 'x-mikka-rpc': '1' })
    assert.equal(response.status, 200, action)
    return decode((await response.json()).result)
  }
  async function observe(bot, sessionId, predicate) {
    let found
    const observed = await observeEveSession(observerFor(bot), bot.bot_id, { sessionId, timeoutMs: 100_000, onEvent(event) {
      if (!predicate(event)) return false
      found = event.data
      return true
    } })
    assert.equal(observed.sessionId, sessionId)
    assert.ok(found, 'Native stream did not contain the required event')
    return found
  }
  async function settled(receipt, bot, { outcome = 'completed', plan = true, expected } = {}) {
    const event = await sourceEvent(receipt.submissionId)
    assert.equal(event.session_id, receipt.sessionId)
    assert.equal(event.payload.planMode === true, plan)
    const observed = await observe(bot, receipt.sessionId, item => item.type === 'turn.settled' && item.data.turnId === event.turn_id)
    assert.equal(observed.outcome, outcome, receipt.scenario)
    await until(async () => (await query(`SELECT 1 FROM eve_turn_settlements WHERE session_id=$1 AND turn_id=$2 AND completed_at IS NOT NULL`,
      [event.session_id, event.turn_id])).length > 0)
    if (expected) assert.ok((await query(
      `SELECT 1 FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 AND message->>'role'='assistant' AND message->>'mikkaStreamId'=$3 AND message::text LIKE $4`,
      [account.userId, bot.bot_id, `eve:${event.session_id}:${event.turn_id}`, `%${expected}%`],
    )).length, 'Settled reply was not projected')
    return event
  }
  const ordinaryBotId = defaultBot.bot_id
  const issueTitle = `Plan acceptance write ${runId}`
  const writes = () => query('SELECT id FROM issues WHERE "userId"=$1 AND title=$2', [account.userId, issueTitle])
  for (const [index, receipt] of receipts.entries()) {
    const event = await settled(receipt, [defaultBot, secondBot][index], { expected: `Plan verified ${runId}:${receipt.scenario}` })
    await progress(item, receipt.scenario, `${receipt.sessionId}:${event.turn_id}`)
  }
  assert.equal((await writes()).length, 0)
  assert.equal((await postNative(endpoint(receipts[0], named.id), {})).status, 404)

  const ordinary = await send(ordinaryBotId, 'ordinary', false)
  const question = (receipt, prompt) => observe(defaultBot, receipt.sessionId, event =>
    event.type === 'interaction.opened' && event.data.request.prompt === prompt)
  await question(ordinary, `Ordinary question ${runId}`)
  const first = await send(ordinaryBotId, 'question')
  const second = await send(ordinaryBotId, 'queued')
  const answer = await postNative(endpoint(ordinary, ordinaryBotId), { message: `Ordinary answer ${runId}` })
  assert.equal(answer.status, 202)
  const asked = await question(first, `Plan question ${runId}:question`)
  const current = await sourceEvent(first.submissionId)
  const [execution] = await query(`SELECT id FROM agent_kit_executions
    WHERE owner_id=$1 AND bot_key=$2 AND execution_key=$3`, [account.userId, ordinaryBotId, `${current.session_id}:${current.turn_id}:0`])
  const tool = (name, input) => observerFor(defaultBot).request('/api/internal/eve/tools', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'execute', name, input, callId: randomUUID(),
      sessionId: current.session_id, turnId: current.turn_id, executionId: execution?.id }),
  })
  const read = await tool('list_issues', {})
  assert.equal(read.status, 200, 'Positive control uses the authorized live Plan tool gateway')
  assert.ok(Array.isArray((await read.json()).output))
  const write = await tool('create_issue', { title: issueTitle, body: 'Owned local acceptance fixture' })
  assert.equal(write.status, 404, 'The same Plan gateway must deny a write')
  assert.equal((await writes()).length, 0)
  await progress(item, 'plan-tool-authorization', `${current.id}:${current.turn_id} read=${read.status} write=${write.status}`)
  const answerPlan = await postNative(endpoint(first, ordinaryBotId), {
    answers: [{ interactionId: asked.interactionId, text: `Structured answer ${runId}` }],
  })
  assert.equal(answerPlan.status, 202)
  const [before, after, queued] = await Promise.all([
    settled(ordinary, defaultBot, { plan: false, expected: `Ordinary answer verified ${runId}` }),
    settled(first, defaultBot, { expected: `Plan verified ${runId}:question` }),
    settled(second, defaultBot, { expected: `Plan verified ${runId}:queued` }),
  ])
  assert.equal(after.turn_id, current.turn_id)
  assert.equal(new Set([before.turn_id, after.turn_id, queued.turn_id]).size, 3)
  await progress(item, 'queued-and-question', `${first.sessionId}:${after.turn_id} interaction=${asked.interactionId} separate=${queued.turn_id}`)

  const chatCounts = async () => (await query(
    `SELECT
      (SELECT count(*) FROM coordinator_events WHERE "userId"=$1) AS events,
      (SELECT count(*) FROM eve_turn_sources WHERE session_id=$2) AS turns,
      (SELECT count(*) FROM issues WHERE "userId"=$1) AS issues`, [account.userId, ordinary.sessionId],
  ))[0]
  const beforeRefusals = await chatCounts()
  for (const [envelope, code] of [
    [{ message: '/plan' }, 'messageRequired'],
    [{ message: '/plan Conflicting steering', turnPolicy: 'steer' }, 'validationGeneric'],
    [{ message: '/plan Conflicting task', clientContext: { taskTitle: 'Refused fixture task' } }, 'validationGeneric'],
  ]) {
    const id = randomUUID()
    const refused = await postNative(endpoint(ordinary, ordinaryBotId), envelope, { 'x-mikka-submission-id': id })
    assert.equal(refused.status, 400, 'Invalid planning admission must fail')
    assert.equal((await refused.json()).code, code)
    assert.equal((await query(`SELECT 1 FROM coordinator_events WHERE "userId"=$1 AND payload->>'submissionId'=$2`,
      [account.userId, id])).length, 0, 'Refusal must not record a source')
    await progress(item, 'refusal', code)
  }
  assert.deepEqual(await chatCounts(), beforeRefusals)
  await progress(item, 'refusal-readback', JSON.stringify(beforeRefusals))
  assert.equal((await writes()).length, 0)

  const failure = await send(ordinaryBotId, 'failure', true, {
    notes: [{ n: 1, kind: 'element', url: origin, label: 'Plan fixture', note: 'Retain this context when retrying' }],
  })
  const original = await settled(failure, defaultBot, { outcome: 'cancelled' })
  const ended = await observe(defaultBot, failure.sessionId, item => item.type === 'session.ended')
  assert.equal(ended.outcome, 'failed')
  assert.equal((await query(
    `SELECT message ? 'mikkaFailure' AS failed FROM coordinator_messages
     WHERE "userId"=$1 AND "botId"=$2 AND message->>'role'='user' AND message#>>'{mikkaUserEvent,id}'=$3`,
    [account.userId, ordinaryBotId, original.id],
  ))[0]?.failed, true, 'A provider failure is projected as retryable')
  assert.equal(original.payload.text, `/plan Bot plan acceptance ${runId}:failure`)
  assert.equal(original.payload.notes[0].note, 'Retain this context when retrying')
  assert.equal((await browserRpc('coordinator.retryCoordinatorTurn', ordinaryBotId)).queued, true)
  const retried = await until(async () => (await query(`SELECT payload->>'submissionId' AS submission_id
    FROM coordinator_events WHERE "userId"=$1 AND "botId"=$2 AND payload->>'taskRequestSourceEventId'=$3
    AND payload ? 'retryOf'`, [account.userId, ordinaryBotId, original.id]))[0])
  const recoveredSource = await sourceEvent(retried.submission_id)
  const recovered = await settled({ ...failure, sessionId: recoveredSource.session_id, submissionId: retried.submission_id },
    defaultBot, { expected: `Plan verified ${runId}:failure` })
  assert.equal(recovered.payload.text, original.payload.text)
  assert.deepEqual(recovered.payload.notes, original.payload.notes)
  assert.notEqual(recovered.session_id, original.session_id)
  await progress(item, 'retry', `${original.session_id}:${original.turn_id} -> ${recovered.session_id}:${recovered.turn_id}`)

  const stopped = await send(ordinaryBotId, 'stop')
  await question(stopped, `Plan question ${runId}:stop`)
  assert.equal((await browserRpc('coordinator.stopCoordinatorTurn', ordinaryBotId)).stopped, true)
  const cancelled = await settled(stopped, defaultBot, { outcome: 'cancelled' })
  const normal = await send(ordinaryBotId, 'write', false)
  assert.equal(normal.sessionId, stopped.sessionId)
  const written = await settled(normal, defaultBot, { plan: false, expected: `Ordinary write verified ${runId}` })
  assert.equal((await writes()).length, 1)
  await progress(item, 'stop-and-normal-followup', `${normal.sessionId}:${cancelled.turn_id}:${written.turn_id}`)
}
