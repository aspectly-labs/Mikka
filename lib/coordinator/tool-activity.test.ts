import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toolAction } from './tool-activity'

test('every tool has an action; unknown tools are other, never a bare "used a tool"', () => {
  assert.equal(toolAction('dispatch_run'), 'dispatch')
  assert.equal(toolAction('dispatch_factory_task'), 'dispatchFactory')
  assert.equal(toolAction('wake_bot_computer'), 'wake')
  assert.equal(toolAction('get_factory_task'), 'viewFactory')
  assert.equal(toolAction('resolve_factory_task'), 'factory')
  assert.equal(toolAction('schedule_create'), 'schedule')
  assert.equal(toolAction('mystery_tool'), 'other')
})
