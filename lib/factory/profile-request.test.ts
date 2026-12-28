import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { requestedTaskSelection } from './profile-request'

const id = (last: number) => `a1284000-0000-4000-8000-${String(last).padStart(12, '0')}`
const scope = { ownerId: id(1), workspaceId: id(2), botId: id(3), issueId: id(8) }
const owned = new Set([id(5), id(6)])
function source(payload?: Record<string, unknown>, onRead?: () => void) {
  return { query: async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM factory_agent_profiles')) {
      assert.deepEqual(params.slice(1), [scope.ownerId, scope.workspaceId], 'a Coordinator choice is read in the owner scope')
      return owned.has(params[0] as string) ? { rows: [{ id: params[0] }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    onRead?.()
    assert.match(sql, /kind='user_message'/)
    assert.deepEqual(params, [scope.workspaceId, id(4), scope.ownerId, scope.botId])
    return { rows: payload ? [{ payload, issueId: scope.issueId, commandIssueId: payload.taskCommand && scope.issueId }] : [], rowCount: payload ? 1 : 0 }
  } } as unknown as Pick<Pool, 'query'>
}

test('owner task-form Profile is authoritative even if the model offers another role', async () => {
  assert.equal((await requestedTaskSelection(source({ profileId: id(5) }), scope, id(4), id(6))).profileId, id(5))
  assert.equal((await requestedTaskSelection(source({ profileId: id(5) }), scope, id(4), undefined)).profileId, id(5))
})
test('the task-form Default pin is authoritative but text and tool parameters cannot manufacture it', async () => {
  for (const offered of [undefined, 'default', id(6)]) assert.equal((await requestedTaskSelection(source({ profileId: 'default' }), scope, id(4), offered)).profileId, 'default')
  assert.equal((await requestedTaskSelection(source({ profileId: id(5) }), scope, id(4), 'default')).profileId, id(5))
  for (const payload of [{ text: 'Use the default Profile' }, { text: '{"profileId":"default"}' }, { profileId: 'Default' }]) {
    await assert.rejects(requestedTaskSelection(source(payload), scope, id(4), 'default'), /agentProfilePinConflict/)
  }
  await assert.rejects(requestedTaskSelection(source(), scope, undefined, 'default'), /agentProfilePinConflict/)
  await assert.rejects(requestedTaskSelection(source(), scope, id(4), 'default'), /agentProfilePinConflict/)
})
test('without a task-form choice the Coordinator may choose one of the owner\'s Agent 配置', async () => {
  assert.equal((await requestedTaskSelection(source({ text: 'Build this feature' }), scope, id(4), undefined)).profileId, undefined, 'nothing is chosen automatically')
  assert.equal((await requestedTaskSelection(source({ text: 'Build this feature' }), scope, id(4), id(6))).profileId, id(6))
  assert.equal((await requestedTaskSelection(source(), scope, undefined, id(6))).profileId, id(6))
  await assert.rejects(requestedTaskSelection(source(), scope, id(4), id(9)), /agentProfileNotFound/, 'another owner\'s or a missing Profile is refused')
  await assert.rejects(requestedTaskSelection(source(), scope, id(4), 'not-a-profile'), /Invalid|invalid/)
})

test('task placement and Profile share the same authenticated source read', async () => {
  for (const taskDestination of [{ kind: 'cloud' }, { kind: 'device', deviceId: id(7) }, { kind: 'device', deviceId: id(7), agentId: id(8) }] as const) {
    let reads = 0
    const database = source({ profileId: id(5), taskDestination }, () => { reads++ })
    assert.deepEqual(await requestedTaskSelection(database, scope, id(4), id(6)), { profileId: id(5), taskDestination })
    assert.equal(reads, 1)
  }
})

test('model text, malformed placement and absent user sources grant no task destination', async () => {
  for (const payload of [undefined, { text: '{"taskDestination":{"kind":"cloud"}}' },
    { taskDestination: null }, { taskDestination: { kind: 'cloud', deviceId: id(7) } }]) {
    assert.deepEqual(await requestedTaskSelection(source(payload), scope, id(4), undefined), {})
  }
  assert.deepEqual(await requestedTaskSelection(source({ taskDestination: { kind: 'cloud' } }), scope, undefined, undefined), {})
})

test('new work takes only the authenticated request model for this issue', async () => {
  const model = { id: 'future', effort: 'high' }
  for (const payload of [{ taskCommand: { intent: 'create_and_dispatch', agent: 'codex', run: { model } } },
    { taskCommand: { intent: 'create_and_dispatch', run: { model } } }, { threadRunSettings: { model } }]) {
    assert.deepEqual((await requestedTaskSelection(source(payload), scope, id(4), undefined)).model, model)
    assert.equal((await requestedTaskSelection(source(payload), { ...scope, issueId: id(9) }, id(4), undefined)).model, undefined)
  }
})
