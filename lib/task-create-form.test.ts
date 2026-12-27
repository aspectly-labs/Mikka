import assert from 'node:assert/strict'
import test from 'node:test'
import { backlogTaskDraft } from './task-create-form'

test('a backlog draft preserves its title, description and valid status', () => {
  const draft = backlogTaskDraft('', '第一行\n\n第二行', 'doing')
  assert.equal(draft.title, '第一行')
  assert.equal(draft.status, 'doing')
  assert.equal(draft.priority, 'normal')
  assert.deepEqual(draft.content, { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: '第一行' }] }, { type: 'paragraph' },
    { type: 'paragraph', content: [{ type: 'text', text: '第二行' }] },
  ] })
  assert.equal(backlogTaskDraft('标题', '', 'unknown' as never).status, 'todo')
})
