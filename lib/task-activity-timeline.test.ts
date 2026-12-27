import assert from 'node:assert/strict'
import test from 'node:test'
import { taskActivityFacts, type IssueActivityEvent } from './task-activity-timeline'

const at = '2026-11-14T14:30:00.000Z'

test('equal clocks preserve source revisions and never infer a run from an actor or time', () => {
  const actor = { type: 'agent' as const, id: 'a1', name: 'Claude Code', avatarUrl: null }
  const history: IssueActivityEvent[] = [
    { id: 'b', at, kind: 'status', actor, source: { kind: 'revision', id: 'b', revision: 2, runId: 'run' } },
    { id: 'a', at, kind: 'created', actor, source: { kind: 'revision', id: 'a', revision: 1, runId: null } },
  ]
  const facts = taskActivityFacts(history, [])
  assert.deepEqual(facts, [
    { kind: 'history', id: 'history:a', at, event: history[1] },
    { kind: 'history', id: 'history:b', at, event: history[0] },
  ])
  assert.deepEqual(taskActivityFacts(history.toReversed(), []), facts)
})

test('a deleted stage keeps its reply target but discloses no text, file or edit time', () => {
  const deleted = {
    id: 'stage', at, author: 'bot', body: 'withdrawn', editedAt: at, deletedAt: at,
    attachments: [{ id: 'file', name: 'removed', size: 1, mediaType: null }],
  }
  const reply = { id: 'answer', author: 'Ada', at: '2026-11-14T14:31:00.000Z', body: 'OK', replyToMessageId: 'stage' }
  const thread = { id: 'thread', author: 'bot', createdAt: at, resolved: false, messages: [deleted, { ...deleted, id: 'hidden' }, reply] }
  const stages = [{ threadId: 'thread', messageId: 'stage' }]
  assert.deepEqual(taskActivityFacts([], [thread], stages), [
    { kind: 'comment', id: 'discussion:thread:stage', threadId: 'thread', messageId: 'stage', actor: 'bot',
      author: 'bot', authorId: null, body: '', at, resolved: false, deleted: true },
    { kind: 'reply', id: 'discussion:thread:answer', threadId: 'thread', messageId: 'answer',
      author: 'Ada', authorId: null, body: 'OK', at: reply.at, resolved: false },
  ])
  assert.deepEqual(taskActivityFacts([], [{ ...thread, messages: [deleted] }], stages), [])
})
