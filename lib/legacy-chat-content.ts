/**
 * Dependency-free historical OpenUI fallback (decision 2026-11-25-remove-openui).
 *
 * New replies are always plain Markdown + native Mikka citations (`[[issue:…]]`,
 * `[[run:…]]`, Markdown links). Older rows stored in `coordinator_messages` or
 * `agent_turns` may still contain historical OpenUI Lang (`root = Stack([...])`).
 * This module parses that historical syntax without any `@openuidev/*` runtime
 * dependency and projects it into readable plain text — never executing JSX,
 * actions or live controls, and never leaking raw DSL syntax.
 */
import { parseProgram, splitLegacySource } from './legacy-chat-content-parser'
import { renderNode } from './legacy-chat-content-render'

/**
 * Extracts readable plain lines from a historical OpenUI reply for sidebar
 * previews and mobile push notifications. Returns `null` when `text` is not
 * historical OpenUI, or `''` when a historical OpenUI reply contains no
 * readable text (e.g. a chart-only or unparseable interactive form card).
 */
export function extractLegacyOpenUIText(text: string, options?: { omitCharts?: boolean }): string | null {
  const split = splitLegacySource(text)
  if (!split) return null
  const parsed = split.parsed !== undefined ? split.parsed : parseProgram(split.source)
  const body = parsed === null
    ? ''
    : renderNode(parsed, { omitCharts: options?.omitCharts ?? false }).join('\n')
  return [split.prose, body].filter(Boolean).join('\n').trim()
}
