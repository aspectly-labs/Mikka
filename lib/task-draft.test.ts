import assert from 'node:assert/strict'
import test from 'node:test'
import { backlogTaskDraft } from './task-draft'

test('a Bot task draft preserves the title and paragraph breaks and starts in todo', () => {
  const draft = backlogTaskDraft('', '第一行\n\n第二行')
  assert.equal(draft.title, '第一行')
  assert.equal(draft.status, 'todo')
  assert.equal(draft.priority, 'normal')
  assert.deepEqual(draft.content, { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: '第一行' }] }, { type: 'paragraph' },
    { type: 'paragraph', content: [{ type: 'text', text: '第二行' }] },
  ] })
  assert.deepEqual(backlogTaskDraft('标题', '').content.content, [{ type: 'paragraph', content: [{ type: 'text', text: '标题' }] }])
})
