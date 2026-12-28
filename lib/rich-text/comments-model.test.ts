import assert from 'node:assert/strict'
import test from 'node:test'
import * as Y from 'yjs'
import { encodedIssueDocument, loadIssueDocument, readIssueThreads, upsertThreadMessage } from '@/lib/task-comments/issue-document'
import { addThread, threadMap } from './comments-model'

test('Factory updates keep persisted discussion IDs and notify observers only on changes', () => {
  const doc = new Y.Doc()
  const threads = threadMap(doc)
  assert.equal(threads, doc.getMap('threads'))
  const origins: unknown[] = []
  threads.observeDeep((_, transaction) => origins.push(transaction.origin))

  const at = '2026-11-23T00:00:00Z'
  const question = { author: 'Bob', authorUserId: 'bob', body: 'Question', at }
  addThread(doc, { id: 't1', author: 'Bob', authorUserId: 'bob', createdAt: at, messages: [question] }, 'seed')
  doc.transact(() => threads.get('t1')!.set('resolved', true), 'resolve')
  const stage = { threadId: 't2', messageId: 'stage-1', author: 'Bot', body: 'Started', at }
  upsertThreadMessage(doc, stage)
  upsertThreadMessage(doc, { ...stage, messageId: 'stage-2', body: 'Review' })
  upsertThreadMessage(doc, { ...stage, body: 'Complete' })
  upsertThreadMessage(doc, { ...stage, body: 'Complete' })
  assert.deepEqual(origins, ['seed', 'resolve', 'discussion', 'discussion', 'discussion'])

  const restored = loadIssueDocument(encodedIssueDocument(doc), { type: 'doc' })
  assert.deepEqual(readIssueThreads(restored), [
    { id: 't1', author: 'Bob', authorUserId: 'bob', createdAt: at, resolved: true, messages: [{ id: 't1-1', ...question }] },
    { id: 't2', author: 'Bot', createdAt: at, resolved: false, messages: [
      { id: 'stage-1', author: 'Bot', body: 'Complete', at },
      { id: 'stage-2', author: 'Bot', body: 'Review', at },
    ] },
  ])
  restored.destroy()
  doc.destroy()
})
