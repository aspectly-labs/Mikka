import type { ToolSet } from 'ai'

/** UI metadata only. Never changes a tool's inputs, execution, result or authority. */
export const TOOL_TARGET_CHARS = 160
/** How long the chat's tool input and output previews are (chat-projection.ts): a preview this long may have been cut. */
export const TOOL_PREVIEW_CHARS = 200
const TOOL_DISPLAY_NAME_CHARS = 128
export const TOOL_OPERATION_CHARS = 128
export const TOOL_IDENTIFIER_SOURCE = '[A-Za-z][A-Za-z0-9_.:-]{0,127}'
export const TOOL_IDENTIFIER_PATTERN = '^' + TOOL_IDENTIFIER_SOURCE + '$'
export const TOOL_ERROR_TEXT_PATTERN = '^(' + TOOL_IDENTIFIER_SOURCE + ')(?: \\((' + TOOL_IDENTIFIER_SOURCE + ')\\))?$'
/** Only these input fields can supply a target in the JSONB projection. */
export const TOOL_TARGET_KEYS = ['identifier', 'title', 'name', 'query', 'q', 'subject', 'repository', 'repo', 'url', 'path', 'operation', 'command', 'cmd', 'text', 'message', 'instruction', 'toolkit'] as const
export const DYNAMIC_TOOL_NAMES = {
  github_call: { field: 'name', prefix: 'GitHub' },
  call_personal_mcp_tool: { field: 'name', prefix: 'MCP' },
  call_app_tool: { field: 'tool', prefix: '' },
} as const
export const TOOL_SPACE = ' \\t\\n\\r\\f\\v'
const SPACE = /[ \t\n\r\f\v]+/g
const IDENTIFIER = new RegExp(TOOL_IDENTIFIER_PATTERN)

export type ToolCallMetadata = { displayName: string; target?: string }
export type ToolResultMetadata = { state: 'done' | 'error'; errorCode?: string; errorDetail?: string }
/** Only compactChatMessage supplies tool data to the stored chat. */
export type ProjectedToolMetadata = {
  target?: unknown; operationName?: unknown; inputPreview?: unknown; quotePreview?: unknown
  status?: unknown; errorCode?: unknown; errorDetail?: unknown; outputPreview?: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function words(value: unknown): string | undefined {
  return typeof value === 'string' ? value.replace(SPACE, ' ').replace(/^ | $/g, '') || undefined : undefined
}
/** Code-point bounds match PostgreSQL left()/char_length(), including emoji. */
function toolLabel(value: unknown, limit: number): string | undefined {
  const text = words(value)
  if (!text) return undefined
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}
function toolIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.exec(value)?.[0] === value ? value : undefined
}
const BRAND_WORDS: Record<string, string> = { api: 'API', github: 'GitHub', gmail: 'Gmail', mcp: 'MCP', notion: 'Notion', slack: 'Slack', ui: 'UI', url: 'URL', id: 'ID', pr: 'PR' }
function readableToolName(name: string): string {
  const text = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
  const value = (words(text) ?? name).split(' ').map((part, index) => {
    const lower = part.toLowerCase()
    return BRAND_WORDS[lower] ?? (index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower)
  }).join(' ')
  return toolLabel(value, TOOL_DISPLAY_NAME_CHARS) ?? name
}
function dynamic(name: string): { field: string; prefix: string } | undefined {
  return Object.hasOwn(DYNAMIC_TOOL_NAMES, name) ? DYNAMIC_TOOL_NAMES[name as keyof typeof DYNAMIC_TOOL_NAMES] : undefined
}
function toolDisplayName(name: string, operation?: unknown): string {
  const entry = dynamic(name), called = words(operation)
  if (!entry || !called) return readableToolName(name)
  const title = readableToolName(Array.from(called).slice(0, TOOL_OPERATION_CHARS).join(''))
  return toolLabel(entry.prefix ? entry.prefix + ' · ' + title : title, TOOL_DISPLAY_NAME_CHARS)!
}
export function toolCallMetadata(name: string, projected: ProjectedToolMetadata): ToolCallMetadata {
  const target = toolLabel(projected.target, TOOL_TARGET_CHARS)
  return { displayName: toolDisplayName(name, projected.operationName), ...(target ? { target } : {}) }
}
export function projectedToolResult(metadata: ProjectedToolMetadata): ToolResultMetadata {
  if (metadata.status !== 'error') return { state: 'done' }
  const errorCode = toolIdentifier(metadata.errorCode), errorDetail = toolIdentifier(metadata.errorDetail)
  return { state: 'error', ...(errorCode ? { errorCode } : {}), ...(errorDetail ? { errorDetail } : {}) }
}
export function withToolDisplayNames(registry: ToolSet): ToolSet {
  return Object.fromEntries(Object.entries(registry).map(([name, definition]) => [name, { ...definition, displayName: toolDisplayName(name) }]))
}
/** Display text from an already redacted catalogue. Descriptions and schemas remain untrusted data. */
export function catalogueToolDisplayName(entry: { name: string; title?: unknown; annotations?: unknown }): string {
  return toolLabel(entry.title, TOOL_DISPLAY_NAME_CHARS) ?? toolLabel(record(entry.annotations)?.title, TOOL_DISPLAY_NAME_CHARS) ?? readableToolName(entry.name)
}
