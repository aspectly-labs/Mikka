import type { JSONContent } from '@tiptap/core'
import { encodeStateAsUpdate } from 'yjs'
import { loadIssueDocument } from '../../lib/task-comments/issue-document'

/** Initialize valid fixtures with the same schema and fragment as the server. */
export function issueDocumentBytes(content: JSONContent) {
  const doc = loadIssueDocument(null, content)
  try { return encodeStateAsUpdate(doc) } finally { doc.destroy() }
}
