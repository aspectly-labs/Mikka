import { randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { dbUrl, seedUser } from './support/workspace-admin-db'
import { seedCoordinator } from './support/coordinator-bot'
import { localRunFixture } from './support/local-run-fixture'
import { cleanAllowedModels } from './support/allowed-model'

test('shared Eve admission compares the displayed account and delivery keeps the admitted choice', { skip: !dbUrl }, async t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_EDITION: 'community',
    MIKKA_LITELLM_URL: 'http://127.0.0.1:11438/v1', MIKKA_LITELLM_MASTER_KEY: 'test-only',
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') })
  const { pool } = await import('../lib/db')
  const { acceptEveMessage } = await import('../lib/eve/submission')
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
  const submit = (expectedModelId: string, requestId = randomUUID()) =>
    acceptEveMessage(scope, 'Summarize this.', { expectedModelId },
      new Request('http://localhost/eve', { headers: { 'x-mikka-submission-id': requestId } }))
  await choose(second.id)
  await assert.rejects(submit(firstOption), { code: 'threadModelUnavailable' })
  assert.equal((await pool.query('SELECT 1 FROM coordinator_events WHERE "userId"=$1', [ownerId])).rowCount, 0)
  await choose(first.id)
  const requestId = randomUUID()
  const { eventId } = await submit(firstOption, requestId)
  const { rows: [event] } = await pool.query('SELECT payload FROM coordinator_events WHERE "userId"=$1 AND id=$2', [ownerId, eventId])
  assert.equal(event.payload.expectedModelId, firstOption)
  await choose(second.id)
  assert.equal((await submit(firstOption, requestId)).eventId, eventId)
  const admitted = await botRuntime(ownerId, botId, event.payload.expectedModelId)
  assert.equal(admitted.modelSelection?.type === 'api_key' && admitted.modelSelection.keyId, first.id)
  await removeApiKey(pool, ownerId, first.id)
  await assert.rejects(botRuntime(ownerId, botId, event.payload.expectedModelId), /threadModelUnavailable/)
  const current = await botRuntime(ownerId, botId)
  assert.equal(current.modelSelection?.type === 'api_key' && current.modelSelection.keyId, second.id)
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
