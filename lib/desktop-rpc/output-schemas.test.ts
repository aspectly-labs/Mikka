import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopActionOutputSchemas } from './output-schemas'

const uuid = '018fa4f0-79f2-7d5c-a4c4-ef21d19d0001'

function schema(name: keyof typeof desktopActionOutputSchemas) {
  const found = desktopActionOutputSchemas[name]
  assert.ok(found, `${name} has a frozen output schema`)
  return found
}

test('initial frozen output fixtures pass their producer schemas', () => {
  const user = { id: 'user_1', name: 'User', email: 'user@example.com', image: null, emailVerified: true }
  assert.equal(schema('desktop.session').safeParse({ user, session: { id: 'session_1' } }).success, true)
  assert.equal(schema('desktop.session').safeParse(null).success, true)
  assert.equal(schema('desktop.accounts').safeParse([{ id: 'account_1', providerId: 'github' }]).success, true)
  assert.equal(schema('issues.getDispatchedTaskReceipt').safeParse({ version: 1, taskId: uuid, identifier: 'MIK-1', dispatch: { sourceEventId: uuid, botId: uuid } }).success, true)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: [uuid] }).success, true)
  assert.equal(schema('artifacts.getArtifactText').safeParse('# Report').success, true)
  assert.equal(schema('artifacts.getArtifactText').safeParse(null).success, true)
})

test('initial frozen output schemas reject additive and malformed fields before wire encoding', () => {
  const user = { id: 'user_1', name: 'User', email: 'user@example.com', image: null, emailVerified: true }
  assert.equal(schema('desktop.session').safeParse({ user, session: { id: 'session_1' }, extra: true }).success, false)
  assert.equal(schema('desktop.accounts').safeParse([{ id: 'account_1', providerId: 'github', extra: true }]).success, false)
  assert.equal(schema('issues.getDispatchedTaskReceipt').safeParse({ version: 1, taskId: uuid, identifier: 'MIK-1', dispatch: { sourceEventId: uuid, botId: uuid }, extra: true }).success, false)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: [uuid], extra: true }).success, false)
  assert.equal(schema('agents.stopRun').safeParse({ stoppedRunIds: ['not-a-uuid'] }).success, false)
})
