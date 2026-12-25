/**
 * Dependency-free historical OpenUI fallback (decision 2026-11-25-remove-openui).
 *
 * New replies are always plain Markdown + native Mikka citations (`[[issue:…]]`,
 * `[[run:…]]`, Markdown links). Older rows stored in `coordinator_messages` or
 * `agent_turns` may still contain historical OpenUI Lang (`root = Stack([...])`).
 * This module parses that historical syntax without any `@openuidev/*` runtime
 * dependency and projects it into readable Markdown or plain text — never
 * executing JSX, actions or live controls, and never leaking raw DSL syntax.
 */
import {
  isComponent,
  KNOWN_COMPONENTS,
  parseProgram,
  splitLegacySource,
  withoutFences,
} from './legacy-chat-content-parser'
import { renderNode } from './legacy-chat-content-render'

/** Whether `text` is a historical OpenUI Lang reply rather than ordinary Markdown. */
export function isLegacyOpenUIReply(text: string): boolean {
  return splitLegacySource(text) !== null
}

/**
 * Extracts readable Markdown from a historical OpenUI reply, combining any
 * leading prose with the card's text, tables, code blocks, lists and citations.
 * Returns `null` when `text` is ordinary Markdown (not historical OpenUI).
 */
export function extractLegacyOpenUIMarkdown(text: string, options?: { omitCharts?: boolean }): string | null {
  const split = splitLegacySource(text)
  if (!split) return null
  const parsed = split.parsed !== undefined ? split.parsed : parseProgram(split.source)
  const body = parsed === null
    ? ''
    : renderNode(parsed, { omitCharts: options?.omitCharts ?? false, rawChipIds: false, markdownBlocks: true }).join('\n\n')
  return [split.prose, body].filter(Boolean).join('\n\n').trim()
}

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
    : renderNode(parsed, { omitCharts: options?.omitCharts ?? false, rawChipIds: false, markdownBlocks: false }).join('\n')
  return [split.prose, body].filter(Boolean).join('\n').trim()
}

/** Project every saved panel into read-only Markdown, never instantiating controls or live cards. */
export function legacyChatContent(response: string): { format: 'markdown' | 'source'; text: string } {
  const split = splitLegacySource(response)
  if (!split) {
    // Only an unfenced `root = SomeComponent(...)` assignment that does not match any known
    // historical component falls back to escaped source; ordinary code fences stay Markdown.
    if (/(?:^|\n)[ \t]*root[ \t]*=[ \t]*[A-Z]\w*[ \t]*\(/.test(withoutFences(response))) {
      return { format: 'source', text: response }
    }
    return { format: 'markdown', text: response }
  }
  const parsed = split.parsed !== undefined ? split.parsed : parseProgram(split.source)
  if (!parsed || (isComponent(parsed) && !KNOWN_COMPONENTS.has(parsed.name))) {
    return { format: 'source', text: response }
  }
  const body = renderNode(parsed, { omitCharts: false, rawChipIds: true, markdownBlocks: true }).join('\n\n')
  const combined = [split.prose, body].filter(Boolean).join('\n\n').trim()
  return { format: 'markdown', text: combined }
}
