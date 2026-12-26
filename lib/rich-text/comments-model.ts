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

export function replyToThread(
  doc: Y.Doc,
  id: string,
  message: Omit<ThreadMessage, 'id'> & { id?: string },
  origin: unknown = 'threads'
) {
  const messages = threadMap(doc).get(id)?.get('messages')
  if (!(messages instanceof Y.Array)) return false
  // The writer's client id keeps two replies sent apart (offline) distinct.
  const messageId = message.id ?? `${id}-${doc.clientID}-${messages.length + 1}`
  if (message.id && messages.toArray().some(item => item.id === messageId)) return true
  if (message.replyToMessageId && !messages.toArray().some(item => item.id === message.replyToMessageId)) return false
  doc.transact(() => messages.push([{ ...message, id: messageId }]), origin)
  return true
}
