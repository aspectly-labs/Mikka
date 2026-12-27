import assert from 'node:assert/strict'
import test from 'node:test'
import * as Y from 'yjs'
import { readDocumentThreads } from '@/lib/task-activity-wake'
import { addThread, replyToThread, threadMap } from './comments-model'

test('Yjs discussions retain message IDs, deduplicate replies and notify observers once per write', () => {
  const doc = new Y.Doc()
  const threads = threadMap(doc)
  assert.equal(threads, doc.getMap('threads'))
  const origins: unknown[] = []
  threads.observeDeep((_, transaction) => origins.push(transaction.origin))

  const at = '2026-11-23T00:00:00Z'
  const seed = { id: 'source-1', author: 'Alice', body: 'Seed', at }
  addThread(doc, { id: 't1', author: seed.author, createdAt: at, messages: [seed] }, 'discussion')
  const question = { author: 'Bob', authorUserId: 'bob', body: 'Question', at }
  addThread(doc, { id: 't2', author: 'Bob', authorUserId: 'bob', createdAt: at, messages: [question] }, 'mobile-comment')
  const reply = { id: 't2-reply', author: 'Alice', body: 'Answer', at }
  assert.equal(replyToThread(doc, 't2', reply), true)
  assert.equal(replyToThread(doc, 't2', { ...reply, body: 'Duplicate' }), true)
  doc.transact(() => threads.get('t2')!.set('resolved', true), 'threads')
  assert.deepEqual(origins, ['discussion', 'mobile-comment', 'threads', 'threads'])

  const restored = new Y.Doc()
  Y.applyUpdate(restored, Y.encodeStateAsUpdate(doc))
  assert.deepEqual(readDocumentThreads(restored), [
    { id: 't1', author: 'Alice', createdAt: at, resolved: false, messages: [seed] },
    { id: 't2', author: 'Bob', authorUserId: 'bob', createdAt: at, resolved: true, messages: [{ id: 't2-1', ...question }, reply] },
  ])
  restored.destroy()
  doc.destroy()
})
