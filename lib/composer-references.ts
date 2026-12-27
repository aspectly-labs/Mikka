import { splitCitations } from './coordinator/citation-parts'

/**
 * Typed references in a message (#2924, #2941). The stored form is the message
 * text itself: a task is `[[issue:<id>]]`, a thread `[[run:<id>]]`, an
 * independent chat `[[chat:<id>]]`, a pull request its GitHub URL. The same
 * markers already carry the Coordinator's citations and the thread mentions
 * (lib/thread-references.ts), so every reader of a message sees one syntax.
 * `messageReferences` derives the issue's `references: [{type, id, offset}]`
 * from that text; nothing stores a second copy that could drift from it.
 */
type ReferenceType = 'task' | 'thread' | 'chat' | 'pr'
export type MessageReference = { type: ReferenceType; id: string; offset: number; length: number }

const PULL_REQUEST = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/

/** Every typed reference in a stored message, in order, with its place in the text. */
export function messageReferences(text: string): MessageReference[] {
  const references: MessageReference[] = []
  let offset = 0
  for (const part of splitCitations(text, true)) {
    if (part.type === 'text') { offset += part.text.length; continue }
    if (part.type === 'chat' || part.type === 'bot') {
      if (part.type === 'bot') { offset += 8 + part.id.length; continue }
      // `[[chat:` + id + `]]`, as the pattern matched it.
      const length = 9 + part.id.length
      references.push({ type: 'chat', id: part.id, offset, length })
      offset += length
      continue
    }
    if (part.type === 'citation' && 'raw' in part && part.kind) references.push({ type: part.kind === 'issue' ? 'task' : 'thread', id: part.id, offset, length: part.raw.length })
    else if (part.type === 'link' && part.label === null && PULL_REQUEST.test(part.url)) references.push({ type: 'pr', id: part.url, offset, length: part.raw.length })
    if ('raw' in part) offset += part.raw.length
  }
  return references
}
