import assert from 'node:assert/strict'
import test from 'node:test'
import { userWorkStatusFromTaskState, userWorkStatusSchema } from './user-work-status'
import { taskStateOf } from './task-state'

test('canonical 6-state enum validates exactly the 6 user display work statuses', () => {
  assert.deepEqual(userWorkStatusSchema.options, ['working', 'waiting', 'needs_you', 'done', 'blocked', 'archived'])
  for (const status of userWorkStatusSchema.options) assert.equal(userWorkStatusSchema.parse(status), status)
  for (const invalid of ['running', 'queued', 'failed', 'todo', 'paused', 'canceled', '']) {
    assert.equal(userWorkStatusSchema.safeParse(invalid).success, false)
  }
})

test('userWorkStatusFromTaskState maps every TaskStateView consistently', () => {
  const todoIssue = { status: 'todo', metadata: { pullRequests: [] } }
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'running', outcome: null })), 'working')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'queued', outcome: null })), 'waiting')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'waiting_input', outcome: null })), 'needs_you')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'failed', outcome: null })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, { runId: 'r1', status: 'paused', outcome: null })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, null, { block: { reason: 'flagged' } })), 'blocked')
  assert.equal(userWorkStatusFromTaskState(taskStateOf({ status: 'done', metadata: { pullRequests: [] } }, null)), 'done')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, null), { archived: true }), 'archived')
  assert.equal(userWorkStatusFromTaskState(taskStateOf(todoIssue, null), { archivedAt: '2026-12-06T00:00:00Z' }), 'archived')
})
