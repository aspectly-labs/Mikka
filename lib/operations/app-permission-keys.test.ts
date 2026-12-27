import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WRITE_ACTIONS } from './write-schema'
import { APPROVAL_WRITE_ACTIONS, LEGACY_WRITE_ACTIONS, appCallAllowed, appPermissionKeys, appPermissionValue, withAppPermission } from './app-permission-keys'

test('only an explicit deny withholds an app call; an old stored ask is not an approval', () => {
  assert.equal(appCallAllowed('allow'), true)
  assert.equal(appCallAllowed('ask'), true)
  assert.equal(appCallAllowed(null), true)
  assert.equal(appCallAllowed(undefined), true)
  assert.equal(appCallAllowed('deny'), false)
})

test('an app key and its legacy write action carry the same choice', () => {
  assert.deepEqual(appPermissionKeys('slack'), ['slack', 'send_slack_message'])
  assert.deepEqual(appPermissionKeys('hubspot'), ['hubspot'])
  assert.equal(appPermissionValue({ slack: 'ask', send_slack_message: 'deny' }, 'slack'), 'allow')
  assert.equal(appPermissionValue({ send_slack_message: 'deny' }, 'slack'), 'deny')
  assert.equal(appPermissionValue({ slack: 'maybe' }, 'slack'), undefined)
})

test('saving one app choice updates both keys and default removes both', () => {
  const saved = withAppPermission({ slack: 'allow', hubspot: 'deny' }, 'slack', 'deny')
  assert.deepEqual(saved, { slack: 'deny', send_slack_message: 'deny', hubspot: 'deny' })
  assert.deepEqual(withAppPermission(saved, 'slack', null), { hubspot: 'deny' })
  assert.deepEqual(withAppPermission({}, 'hubspot', 'deny'), { hubspot: 'deny' })
})

test('every first-class write action is governed by its app key', () => {
  const writes = [...WRITE_ACTIONS, ...Object.keys(APPROVAL_WRITE_ACTIONS)]
  for (const action of writes) {
    const app = LEGACY_WRITE_ACTIONS[action]
    assert.equal(typeof app, 'string', action)
    assert.deepEqual(appPermissionKeys(app), [app, ...writes.filter(other => LEGACY_WRITE_ACTIONS[other] === app)], action)
    assert.deepEqual(withAppPermission({}, app, 'deny'),
      Object.fromEntries([app, ...writes.filter(other => LEGACY_WRITE_ACTIONS[other] === app)].map(key => [key, 'deny'])), action)
  }
})
