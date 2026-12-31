import { randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { dbUrl, seedUser } from './support/workspace-admin-db'
import { seedCoordinator } from './support/coordinator-bot'
import { localRunFixture } from './support/local-run-fixture'
import { cleanAllowedModels } from './support/allowed-model'

test('shared Eve admission compares the displayed account and delivery keeps the admitted choice', { skip: !dbUrl }, async t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'community', BETTER_AUTH_URL: undefined,
    MIKKA_LITELLM_URL: 'http://127.0.0.1:11438/v1', MIKKA_LITELLM_MASTER_KEY: 'test-only',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { db, pool } = await import('../lib/db')
  const { acceptEveMessage } = await import('../lib/eve/submission')
  const { registerSession } = await import('../lib/eve/scope')
  const { apiKeyOptionId } = await import('../lib/bot-model-menu-view')
  const { setBotApiKeyChoice, removeApiKey, updateApiKey } = await import('../lib/model-api-keys')
  const { botRuntime } = await import('../workflows/coordinator/agent-kit-steps')
  const { workspaceDeletionStatements } = await import('../lib/workspace-rows')
  const { deletionStatements } = await import('../lib/account/delete')
  const { changeOrder, orderView } = await import('../lib/model-order')
  const ownerId = await seedUser(pool, 'eve-account')
  const { botId, workspaceId } = await seedCoordinator(ownerId)
  t.after(async () => {
    await cleanAllowedModels(pool, [ownerId])
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId"=$1', [ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
    assert.equal((await pool.query('SELECT 1 FROM bot_model_choices WHERE "ownerId"=$1', [ownerId])).rowCount, 0)
  })
  const scope = { ownerId, workspaceId, botId, surface: 'web' as const }
  const { addKey } = await localRunFixture(pool, [], 'eve-account')
  const model = 'deepseek-v4-pro'
  const first = await addKey(ownerId, 'deepseek', [model])
  const initial = await botRuntime(ownerId, botId)
  assert.equal(initial.modelSelection?.type === 'api_key' && initial.modelSelection.keyId, first.id)
  const second = await addKey(ownerId, 'deepseek', [model])
  assert.deepEqual(await botRuntime(ownerId, botId), initial, 'a new key cannot displace an admitted default')
  const firstOption = apiKeyOptionId(first.id, model)
  const choose = (keyId: string) => setBotApiKeyChoice(pool, scope, botId, keyId, model)
  const request = (id = randomUUID()) => new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': id } })
  const submit = (expectedModelId?: string, requestId = randomUUID()) =>
    acceptEveMessage(scope, 'Summarize this.', { expectedModelId }, request(requestId))
  await choose(second.id)
  await assert.rejects(submit(firstOption), { code: 'threadModelUnavailable' })
  assert.equal((await pool.query('SELECT 1 FROM coordinator_events WHERE "userId"=$1', [ownerId])).rowCount, 0)
  await choose(first.id)
  const implicitId = randomUUID()
  const [accepted, replay] = await Promise.all([submit(undefined, implicitId), submit(undefined, implicitId)])
  assert.deepEqual(replay, accepted)
  const requestId = randomUUID()
  const { eventId } = await submit(firstOption, requestId)
  const { rows: [event] } = await pool.query('SELECT payload FROM coordinator_events WHERE "userId"=$1 AND id=$2', [ownerId, eventId])
  assert.equal(event.payload.expectedModelId, firstOption)
  await choose(second.id)
  const { rows: [implicit] } = await pool.query('SELECT payload FROM coordinator_events WHERE "userId"=$1 AND id=$2', [ownerId, accepted.eventId])
  const delivered = await botRuntime(ownerId, botId, implicit.payload.expectedModelId)
  assert.equal(delivered.modelSelection?.type === 'api_key' && delivered.modelSelection.keyId, first.id)
  assert.equal(accepted.expectedModelId, firstOption)
  assert.deepEqual(await submit(undefined, implicitId), accepted)
  await assert.rejects(submit(apiKeyOptionId(second.id, model), implicitId), /submissionConflict/)
  assert.equal((await submit()).expectedModelId, apiKeyOptionId(second.id, model))
  assert.equal((await submit(firstOption, requestId)).eventId, eventId)
  const admitted = await botRuntime(ownerId, botId, event.payload.expectedModelId)
  assert.equal(admitted.modelSelection?.type === 'api_key' && admitted.modelSelection.keyId, first.id)
  await t.test('a queued Goal, continuation and resume keep the starting payer', async () => {
    const { admitEveGoalTurn, eveGoalModelId, settleEveGoalTurn, recordEveGoalControl } = await import('../lib/eve/goal-store')
    const sessionId = 'wrun_' + randomUUID()
    await registerSession(scope, sessionId)
    await choose(first.id)
    const { goalStart } = await acceptEveMessage(scope, '/goal Check the report', {}, request(), undefined, sessionId, async () => true)
    assert.ok(goalStart)
    await choose(second.id)
    const admit = async (turnId: string, authority: Parameters<typeof admitEveGoalTurn>[1]['authority']) => {
      assert.ok(await admitEveGoalTurn(scope, { sessionId, turnId, deliveryId: randomUUID(), authority }))
      assert.equal(await eveGoalModelId(scope, { sessionId, turnId }), firstOption)
    }
    await admit('start', goalStart)
    const next = await settleEveGoalTurn(scope, { sessionId, turnId: 'start', outcome: 'completed' })
    assert.ok(next)
    await admit('next', next)
    await settleEveGoalTurn(scope, { sessionId, turnId: 'next', outcome: 'failed' })
    const { resume } = await recordEveGoalControl(scope, {
      sessionId, goalId: goalStart.goalId, generation: goalStart.generation, operationId: randomUUID(), kind: 'resume',
    })
    assert.ok(resume)
    await admit('resume', resume)
    assert.equal(await eveGoalModelId(scope, { sessionId, turnId: 'next' }), null)
    assert.equal(await eveGoalModelId({ ...scope, botId: randomUUID() }, { sessionId, turnId: 'resume' }), null)
  })
  await removeApiKey(pool, ownerId, first.id)
  assert.deepEqual(await submit(undefined, implicitId), accepted)
  await assert.rejects(botRuntime(ownerId, botId, implicit.payload.expectedModelId), /threadModelUnavailable/)
  await assert.rejects(botRuntime(ownerId, botId, event.payload.expectedModelId), /threadModelUnavailable/)
  const current = await botRuntime(ownerId, botId)
  assert.equal(current.modelSelection?.type === 'api_key' && current.modelSelection.keyId, second.id)
  await t.test('a failed task without a payer cannot acquire one from the current Bot on retry', async () => {
    const { projectTurnState } = await import('../lib/eve/projection')
    const { finishEveTurn } = await import('../lib/eve/settlement')
    const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
    const text = 'Summarize the task'
    const sessionId = 'wrun_' + randomUUID(), turnId = randomUUID()
    const original = await recordPersonalSubmission(db, ownerId, text, {
      botId, submissionId: randomUUID(), taskCommand: { version: 1, intent: 'create_and_dispatch', description: text },
    })
    await registerSession(scope, sessionId)
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)', [sessionId, turnId, original.eventId])
    await projectTurnState(scope, sessionId, turnId, true)
    await finishEveTurn(scope, { sessionId, turnId, outcome: 'failed',
      messages: [{ role: 'assistant', content: [], mikkaStreamId: `eve:${sessionId}:${turnId}`, mikkaFailure: 'turn_failed' }] })
    const { rows: [failed] } = await pool.query(`SELECT position FROM coordinator_messages
      WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3 AND message ? 'mikkaFailure'`, [ownerId, botId, original.eventId])
    const retry = await acceptEveMessage(scope, text, { retryOf: failed.position }, request())
    const { rows: [retried] } = await pool.query('SELECT payload FROM coordinator_events WHERE "userId"=$1 AND id=$2', [ownerId, retry.eventId])
    assert.equal(retried.payload.taskRequestSourceEventId, original.eventId)
    assert.equal(retry.expectedModelId, null)
    await assert.rejects(botRuntime(ownerId, botId, retried.payload.expectedModelId), /executionModelUnknown/)
  })
  const source = { kind: 'api_key' as const, keyId: second.id }
  await changeOrder(pool, scope, { kind: 'location', location: 'local' })
  await changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', source, model }] })
  const replacement = await updateApiKey(pool, ownerId, second.id, { apiKey: randomBytes(24).toString('hex') }, {
    fetch: async () => Response.json({ data: [{ id: model }] }),
  })
  assert.notEqual(replacement.id, second.id)
  const order = await orderView(pool, scope, async () => [])
  assert.ok(order.customized)
  assert.deepEqual(order.entries[0].source, source)
  assert.equal(order.entries[0].block?.reason, 'missing')
  assert.ok(order.candidates.length > 0)
  assert.ok(order.candidates.every(row => row.source.kind === 'api_key' && row.source.keyId === replacement.id && !row.added))
  await assert.rejects(botRuntime(ownerId, botId), /executionModelUnknown/)
  await assert.rejects(submit(), { code: 'threadModelUnavailable' })
  await assert.rejects(submit(apiKeyOptionId(second.id, model)), { code: 'threadModelUnavailable' })
  await assert.rejects(submit(apiKeyOptionId(replacement.id, model)), { code: 'threadModelUnavailable' })
  await choose(replacement.id)
  const resumed = await botRuntime(ownerId, botId)
  assert.equal(resumed.modelSelection?.type === 'api_key' && resumed.modelSelection.keyId, replacement.id)
  const workspace = await workspaceDeletionStatements(pool, workspaceId)
  const account = await deletionStatements(pool, ownerId, { solo: [workspaceId], shared: [], keptIssueIds: [], keptProjectIds: [] })
  for (const table of ['bot_model_choices', 'bot_device_models', 'model_api_keys']) {
    assert.ok(workspace.some(row => row.table === table), table)
    assert.ok(account.some(row => row.table === table), table)
  }
})
