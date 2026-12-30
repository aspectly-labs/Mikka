import * as Y from 'yjs'
import type { ThreadMessage } from '@/lib/task-discussion'

interface ThreadSeed {
  id: string
  author: string
  authorUserId?: string
  createdAt: string
  messages: (ThreadMessage | Omit<ThreadMessage, 'id'>)[]
}

export function threadMap(doc: Y.Doc) {
  return doc.getMap<Y.Map<unknown>>('threads')
}

export function addThread(doc: Y.Doc, seed: ThreadSeed, origin: unknown) {
  const thread = new Y.Map<unknown>()
  thread.set('id', seed.id)
  thread.set('author', seed.author)
  if (seed.authorUserId) thread.set('authorUserId', seed.authorUserId)
  thread.set('createdAt', seed.createdAt)
  thread.set('resolved', false)
  const messages = new Y.Array<ThreadMessage>()
  messages.push(seed.messages.map((message, index) =>
    'id' in message ? message : { id: `${seed.id}-${index + 1}`, ...message }))
  thread.set('messages', messages)
  doc.transact(() => threadMap(doc).set(seed.id, thread), origin)
}
