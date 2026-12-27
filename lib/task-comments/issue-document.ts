import 'server-only'
import { serverIssueSchema } from '@/lib/issue-editor-schema-snapshot'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { addThread, threadMap } from '@/lib/rich-text/comments-model'
import type { ThreadMessage, ThreadRecord } from '@/lib/task-discussion'
import type { JSONContent } from '@tiptap/core'
import * as Y from 'yjs'

export function loadIssueDocument(state: string | null, content: JSONContent) {
  const doc = new Y.Doc()
  if (state) Y.applyUpdate(doc, Buffer.from(state, 'base64'))
  else prosemirrorJSONToYXmlFragment(serverIssueSchema(), content, doc.getXmlFragment('default'))
  return doc
}

export function readIssueThreads(doc: Y.Doc): ThreadRecord[] {
  const value = threadMap(doc).toJSON() as Record<string, ThreadRecord>
  return Object.values(value).filter(thread => typeof thread?.id === 'string' && Array.isArray(thread.messages))
}

export function upsertThreadMessage(doc: Y.Doc, input: { threadId: string; messageId: string; author: string; authorUserId?: string; body: string; at: string }) {
  const next: ThreadMessage = { id: input.messageId, author: input.author, body: input.body, at: input.at, ...(input.authorUserId ? { authorUserId: input.authorUserId } : {}) }
  const thread = threadMap(doc).get(input.threadId)
  if (!thread) {
    addThread(doc, { id: input.threadId, author: input.author, createdAt: input.at, messages: [next] }, 'discussion')
    return
  }
  const messages = thread.get('messages')
  if (!(messages instanceof Y.Array)) return
  const current = messages.toArray() as ThreadMessage[]
  const index = current.findIndex(message => message.id === input.messageId)
  doc.transact(() => {
    if (index < 0) messages.push([next])
    else {
      const previous = current[index]!
      if (previous.body !== next.body || previous.author !== next.author || (input.authorUserId && previous.authorUserId !== input.authorUserId)) {
        messages.delete(index, 1)
        messages.insert(index, [{ ...previous, ...next }])
      }
    }
  }, 'discussion')
}

export function encodedIssueDocument(doc: Y.Doc) {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  if (state.length > 1_400_000) throw new Error('Issue collaboration data exceeds the supported size')
  return state
}
