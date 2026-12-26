import assert from 'node:assert/strict'
import test from 'node:test'
import { createIssueStateInput, issueStateType, updateIssueStateInput } from './issue-states'

// Decision 2026-11-19-2115: Open is backlog…review, Closed is done, canceled and duplicate.
test('a state type follows its category', () => {
  assert.deepEqual((['backlog', 'todo', 'doing', 'review', 'done', 'canceled', 'duplicate'] as const).map(issueStateType), ['open', 'open', 'open', 'open', 'closed', 'closed', 'closed'])
})

test('inputs: names are trimmed and bounded, the category is fixed once created', () => {
  const workspaceId = '10000000-0000-4000-8000-000000000001', id = '10000000-0000-4000-8000-000000000002'
  assert.equal(createIssueStateInput.parse({ workspaceId, name: '  Building ', category: 'doing', icon: 'half', color: 'blue' }).name, 'Building')
  assert.throws(() => createIssueStateInput.parse({ workspaceId, name: '   ', category: 'doing', icon: 'half', color: 'blue' }))
  assert.throws(() => createIssueStateInput.parse({ workspaceId, name: 'x'.repeat(61), category: 'doing', icon: 'half', color: 'blue' }))
  assert.throws(() => createIssueStateInput.parse({ workspaceId, name: 'Needs you', category: 'needs_you', icon: 'hand', color: 'red' }))
  assert.throws(() => createIssueStateInput.parse({ workspaceId, name: 'Bars', category: 'todo', icon: 'bars-1', color: 'gray' }), 'priority bars are not states')
  assert.throws(() => updateIssueStateInput.parse({ workspaceId, id, color: 'text-info-foreground' }))
  assert.equal(updateIssueStateInput.parse({ workspaceId, id, name: null }).name, null)
  assert.throws(() => updateIssueStateInput.parse({ workspaceId, id, category: 'done' }))
})
