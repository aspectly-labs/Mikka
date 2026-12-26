import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatTool } from './context'
import { toolAction, toolFailure } from './tool-activity'

const tool = (name: string, extra: Partial<ChatTool> = {}): ChatTool => ({ call: name, name, state: 'done', ...extra })

test('a tool that answers an error is a failure, with its code as the reason', () => {
  assert.deepEqual(toolFailure(tool('dispatch_factory_task', { output: '{"error": "factoryNotFound"}' })), { failed: true, reason: 'factoryNotFound' })
  assert.deepEqual(toolFailure(tool('get_issue', { output: '{"ok": false, "reason": "notFound"}' })), { failed: true, reason: 'notFound' })
  assert.deepEqual(toolFailure(tool('dispatch_run', { state: 'error', output: 'no device' })), { failed: true, reason: 'no device' })
})

test('a result that only mentions an error further in is not a failure, and an empty result is not either', () => {
  assert.deepEqual(toolFailure(tool('list_runs', { output: '{"runs": [{"id": "r1", "error": "old"}]}' })), { failed: false, reason: null })
  assert.deepEqual(toolFailure(tool('list_runs', { output: '{"runs": [{"id": "r1", "ok": false}], "ok": true}' })), { failed: false, reason: null }, 'a nested ok:false is the item\'s')
  assert.deepEqual(toolFailure(tool('list_runs', { output: '{"runs": [{"id": "r1", "ok": false, "reason": "stale"' })), { failed: false, reason: null }, 'nor in a cut preview')
  assert.deepEqual(toolFailure(tool('get_run', { output: '{"error": "notFound", "detail": "' + 'x'.repeat(300) })), { failed: true, reason: 'notFound' }, 'a cut preview that opens with an error failed')
  assert.deepEqual(toolFailure(tool('list_issues', { output: '[]' })), { failed: false, reason: null })
  for (const output of ['{"error": "", "items": []}', '{"error": null}', '{"error": false, "ok": true}', '{"error": "", "items": [' + '"x",'.repeat(60)]) {
    assert.deepEqual(toolFailure(tool('list_issues', { output })), { failed: false, reason: null }, `an empty error is no error: ${output.slice(0, 30)}`)
  }
})

test('every tool has an action; unknown tools are other, never a bare "used a tool"', () => {
  assert.equal(toolAction('dispatch_run'), 'dispatch')
  assert.equal(toolAction('dispatch_factory_task'), 'dispatchFactory')
  assert.equal(toolAction('wake_bot_computer'), 'wake')
  assert.equal(toolAction('get_factory_task'), 'viewFactory')
  assert.equal(toolAction('resolve_factory_task'), 'factory')
  assert.equal(toolAction('schedule_create'), 'schedule')
  assert.equal(toolAction('mystery_tool'), 'other')
})
