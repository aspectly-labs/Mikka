import type { Schema } from '@tiptap/pm/model'
import type { JSONContent } from '@tiptap/core'
import { safeErrorSummary } from './primitives/cleanup'

const EMPTY_DOCUMENT: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] }
const WARNED_ISSUE_LIMIT = 200
const warned = new Set<string>()

function warnOnce(issueId: string, error?: unknown) {
  if (warned.has(issueId)) return
  // Bounded: evict the oldest id so a long-lived tab or server never grows this set without limit.
  if (warned.size >= WARNED_ISSUE_LIMIT) warned.delete(warned.values().next().value as string)
  warned.add(issueId)
  if (error !== undefined) console.warn(`Issue ${issueId} has invalid content; opened read-only`, safeErrorSummary(error))
  else console.warn(`Issue ${issueId} has invalid content; opened read-only`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
// ProseMirror rejects `text: ''`; dropping only those nodes keeps the rest of the document.
function dropEmptyText(node: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(node.content)) return node
  return { ...node, content: node.content.filter(child => !(isRecord(child) && child.type === 'text' && child.text === '')).map(child => isRecord(child) ? dropEmptyText(child) : child) }
}

/** Sanitized content that the schema accepts, or null when it cannot be rendered safely. */
export function readIssueContent(schema: Schema, content: unknown, issueId?: string): JSONContent | null {
  try {
    if (isRecord(content) && content.type === 'doc') {
      let clean = dropEmptyText(content)
      if (!Array.isArray(clean.content) || clean.content.length === 0) clean = { ...clean, content: EMPTY_DOCUMENT.content }
      schema.nodeFromJSON(clean).check()
      return clean as JSONContent
    }
  } catch (error) {
    if (issueId) warnOnce(issueId, error)
    else console.warn('Issue document has invalid content; opened read-only', safeErrorSummary(error))
    return null
  }
  if (issueId) warnOnce(issueId)
  return null
}
