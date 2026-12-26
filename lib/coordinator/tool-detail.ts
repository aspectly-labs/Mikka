import type { ChatTool } from './context'
import { toolAction } from './tool-activity'

/**
 * A preview's top-level fields. A preview is cut at 200 characters, so when it is not whole JSON its leading
 * `"key": value` pairs are read one by one; a string cut short is read as what arrived plus an ellipsis, and ends the read.
 */
export function previewFields(text: string | undefined): Record<string, unknown> {
  if (!text) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : Array.isArray(parsed) ? { items: parsed } : {}
  } catch {
    // boundary-fallback: stored 200-char tool previews are truncated mid-JSON; fall back to incremental leading-pair parser
  }
  const fields: Record<string, unknown> = {}
  const pair = /"([^"\\]+)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)\s*[,}]/y
  pair.lastIndex = text.indexOf('{') + 1
  if (pair.lastIndex === 0) return fields
  let at = pair.lastIndex
  for (let match = pair.exec(text); match; match = pair.exec(text)) {
    fields[match[1]] = JSON.parse(match[2]) as unknown
    while (pair.lastIndex < text.length && /\s/.test(text[pair.lastIndex])) pair.lastIndex++
    at = pair.lastIndex
  }
  // The cut fell inside a string value: keep what arrived of it.
  const tail = /"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\.)*)\\?$/y
  tail.lastIndex = at
  const cut = tail.exec(text)
  if (cut) {
    const partial = cut[2].replace(/\\u[0-9a-fA-F]{0,3}$/, '')
    try { fields[cut[1]] = `${(JSON.parse(`"${partial}"`) as string).trimEnd()}…` }
    catch {
      // boundary-fallback: partial trailing string escape split by 200-char truncation cannot be unescaped; omit only that tail field
    }
  }
  return fields
}

const WHOLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function id(fields: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = fields[key]
    if (typeof value !== 'string') continue
    const candidate = value.trim()
    if (WHOLE_UUID.test(candidate)) return candidate
  }
  return null
}

/** Only cite the task or thread acted on. Dispatches already have their own thread cards. */
export function toolCitations(tool: Pick<ChatTool, 'name' | 'input' | 'output' | 'quote' | 'state'>): string[] {
  if (tool.state !== 'done') return []
  const action = toolAction(tool.name)
  const input = previewFields(tool.input)
  const output = previewFields(tool.output)
  switch (action) {
    case 'messageThread':
    case 'stopThread': {
      const run = id(input, ['runId', 'threadId'])
      return run ? [`[[run:${run}]]`] : []
    }
    case 'createIssue':
    case 'updateIssue': {
      const issue = id(output, ['id', 'issueId']) ?? id(input, ['issueId', 'id'])
      return issue ? [`[[issue:${issue}]]`] : []
    }
    case 'viewIssues':
    case 'viewThreads': {
      const object = id(input, ['runId', 'issueId', 'id']) ?? id(output, ['id', 'issueId', 'runId'])
      const kind = action === 'viewThreads' ? 'run' : 'issue'
      return object ? [`[[${kind}:${object}]]`] : []
    }
    default:
      return []
  }
}
