import { previewFields } from '@/lib/coordinator/tool-detail'

export type CodexFileChangeKind = 'add' | 'update' | 'delete'

export type CodexFileChange = {
  path: string
  changeKind: CodexFileChangeKind
  linesAdded?: number
  linesRemoved?: number
  diff?: string
}

export const MAX_OUTPUT_CHARS = 8192
const MAX_OUTPUT_HALF_CHARS = 4096
const MAX_DIFF_CHARS = 8192
export const MAX_DETAIL_CHARS = 200
export const MAX_ERROR_CHARS = 1000
const MAX_JSON_STRING_CHARS = 1024
const MAX_JSON_KEYS = 24
const MAX_JSON_ITEMS = 20
const MAX_JSON_DEPTH = 4

export const EDIT_NAMES = new Set([
  'edit', 'multiedit', 'write', 'notebookedit', 'apply_patch', 'delete', 'delete_file', 'remove_file',
  'move', 'move_file', 'rename_file', 'write_file', 'create_file', 'edit_file', 'str_replace',
])

export function truncateEnd(value: string, limit: number): string {
  const chars = Array.from(value)
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : value
}

export function truncateMiddle(value: string, limit = MAX_OUTPUT_CHARS): string {
  if (value.length <= limit) return value
  const half = Math.min(MAX_OUTPUT_HALF_CHARS, Math.floor((limit - 20) / 2))
  return `${value.slice(0, half)}\n[output truncated]\n${value.slice(-half)}`
}

export function nonEmptyString(value: unknown, limit = MAX_DETAIL_CHARS, collapseWhitespace = true): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = collapseWhitespace ? value.replace(/\s+/g, ' ').trim() : value.trim()
  if (!text) return undefined
  return truncateEnd(text, limit)
}

export function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function validDurationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

export function validTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value)
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined
  }
  return undefined
}

export function validExitCode(value: unknown): number | null | undefined {
  if (value === null) return null
  if (typeof value === 'number' && Number.isInteger(value)) return value
  return undefined
}

export function basenameOf(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function boundValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return truncateEnd(value, MAX_JSON_STRING_CHARS)
  if (depth >= MAX_JSON_DEPTH) return Array.isArray(value) ? `[${value.length} items]` : '[object]'
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_JSON_ITEMS).map(item => boundValue(item, depth + 1))
    if (value.length > MAX_JSON_ITEMS) out.push(`… +${value.length - MAX_JSON_ITEMS} more`)
    return out
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    const out: Record<string, unknown> = {}
    for (const [key, entry] of entries.slice(0, MAX_JSON_KEYS)) {
      if (entry !== undefined) out[key] = boundValue(entry, depth + 1)
    }
    return out
  }
  return undefined
}

export function parseRawJson(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      const partial = previewFields(trimmed)
      if (Object.keys(partial).length > 0) return partial
    }
  }
  return trimmed
}

export function parseBoundedPayload(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') return boundValue(raw)
  const parsed = parseRawJson(raw)
  if (parsed === undefined) return undefined
  return typeof parsed === 'string' ? truncateMiddle(parsed, MAX_OUTPUT_CHARS) : boundValue(parsed)
}

export function resolveTiming(input: {
  startedAtMs?: unknown
  completedAtMs?: unknown
  durationMs?: unknown
  ms?: unknown
}): { startedAtMs?: number; completedAtMs?: number; durationMs?: number } {
  let startedAtMs = validTimestampMs(input.startedAtMs)
  let completedAtMs = validTimestampMs(input.completedAtMs)
  let durationMs = validDurationMs(input.durationMs ?? input.ms)

  if (durationMs !== undefined && startedAtMs !== undefined && completedAtMs !== undefined) {
    // When both chunks arrived in the same DB batch (identical insert times), align `startedAtMs`
    // backwards from the batch completion timestamp using the measured runtime so clocks stay consistent.
    if (startedAtMs === completedAtMs && durationMs > 0) {
      startedAtMs = Math.max(1, completedAtMs - durationMs)
    } else if (completedAtMs < startedAtMs) {
      completedAtMs = startedAtMs + durationMs
    }
  } else if (durationMs === undefined && startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs >= startedAtMs) {
    durationMs = Math.round(completedAtMs - startedAtMs)
  } else if (completedAtMs === undefined && startedAtMs !== undefined && durationMs !== undefined) {
    completedAtMs = startedAtMs + durationMs
  }

  return {
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function countLineDiff(oldText: string, newText: string): { linesAdded: number; linesRemoved: number; diff: string } {
  const oldLines = oldText.length === 0 ? [] : oldText.split('\n')
  const newLines = newText.length === 0 ? [] : newText.split('\n')
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix)
  const added = newLines.slice(prefix, newLines.length - suffix)
  const diffLines = [...removed.map(line => `-${line}`), ...added.map(line => `+${line}`)]
  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    diff: truncateEnd(diffLines.join('\n'), MAX_DIFF_CHARS),
  }
}

function parsePatchText(patchText: string): CodexFileChange[] {
  const changes: CodexFileChange[] = []
  const lines = patchText.split('\n')
  let current: { path: string; changeKind: CodexFileChangeKind; added: number; removed: number; lines: string[] } | null = null

  const flush = () => {
    if (!current) return
    changes.push({
      path: current.path,
      changeKind: current.changeKind,
      linesAdded: current.added,
      linesRemoved: current.removed,
      ...(current.lines.length ? { diff: truncateEnd(current.lines.join('\n'), MAX_DIFF_CHARS) } : {}),
    })
    current = null
  }

  for (const line of lines) {
    const codexFile = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
    if (codexFile) {
      flush()
      const kindMap: Record<string, CodexFileChangeKind> = { Add: 'add', Update: 'update', Delete: 'delete' }
      current = { path: codexFile[2].trim(), changeKind: kindMap[codexFile[1]], added: 0, removed: 0, lines: [] }
      continue
    }
    const codexMove = /^\*\*\* Move to: (.+)$/.exec(line)
    if (codexMove && current) {
      current.path = codexMove[1].trim()
      continue
    }
    const gitDiff = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (gitDiff) {
      flush()
      current = { path: gitDiff[2].trim(), changeKind: 'update', added: 0, removed: 0, lines: [] }
      continue
    }
    if (current) {
      if (line.startsWith('new file mode ')) { current.changeKind = 'add'; continue }
      if (line.startsWith('deleted file mode ')) { current.changeKind = 'delete'; continue }
      if (line === '*** End Patch' || line === '*** End of File') continue
      if (line.startsWith('+++') || line.startsWith('---')) {
        if (line.startsWith('--- /dev/null')) current.changeKind = 'add'
        else if (line.startsWith('+++ /dev/null')) current.changeKind = 'delete'
        continue
      }
      if (line.startsWith('+')) { current.added++; current.lines.push(line) }
      else if (line.startsWith('-')) { current.removed++; current.lines.push(line) }
      else if (line.startsWith('@@') || line.startsWith(' ')) { current.lines.push(line) }
    }
  }
  flush()
  return changes
}

export function extractFileChanges(
  name: string,
  args: Record<string, unknown>,
  rawOutput: string | undefined,
  fallbackTarget?: string,
  rawInputText?: string,
  fileChangeEvents?: readonly CodexFileChange[],
): CodexFileChange[] {
  // 1. Authoritative per-file change events emitted by the Codex daemon adapter (`data-file-change`).
  if (fileChangeEvents && fileChangeEvents.length > 0) {
    return fileChangeEvents.map(entry => ({ ...entry }))
  }

  // 2. Patch text (`*** Update File:` or `diff --git`).
  const patchText = [rawInputText, args.patch, args.input, args.diff, rawOutput].find(
    (v): v is string => typeof v === 'string' && (v.includes('*** ') || v.includes('diff --git ')),
  )
  if (patchText) {
    const parsed = parsePatchText(patchText)
    if (parsed.length > 0) return parsed
  }

  // 3. Multi-file list from Codex `apply_patch` input (`input: { files: [...] }`).
  if (Array.isArray(args.files)) {
    const files = args.files
      .map(entry => nonEmptyString(entry, 400, false))
      .filter((entry): entry is string => Boolean(entry))
    if (files.length > 0) {
      return files.map(filePath => ({ path: filePath, changeKind: 'update' as const }))
    }
  }

  const lower = name.toLowerCase()
  const path = nonEmptyString(
    args.file_path ?? args.path ?? args.Path ?? args.TargetFile ?? args.notebook_path ?? args.file ?? args.destination ?? args.to ?? fallbackTarget,
    400,
    false,
  )
  if (!path) return []

  if (lower.includes('delete') || lower.includes('remove')) {
    return [{ path, changeKind: 'delete' }]
  }

  if (Array.isArray(args.edits)) {
    let linesAdded = 0
    let linesRemoved = 0
    const diffParts: string[] = []
    for (const edit of args.edits) {
      const rec = recordOf(edit)
      const oldText = typeof rec.old_string === 'string' ? rec.old_string : typeof rec.old_str === 'string' ? rec.old_str : undefined
      const newText = typeof rec.new_string === 'string' ? rec.new_string : typeof rec.new_str === 'string' ? rec.new_str : undefined
      if (oldText !== undefined && newText !== undefined) {
        const computed = countLineDiff(oldText, newText)
        linesAdded += computed.linesAdded
        linesRemoved += computed.linesRemoved
        if (computed.diff) diffParts.push(computed.diff)
      }
    }
    return [{
      path,
      changeKind: 'update',
      linesAdded,
      linesRemoved,
      ...(diffParts.length ? { diff: truncateEnd(diffParts.join('\n...\n'), MAX_DIFF_CHARS) } : {}),
    }]
  }

  const oldText = typeof args.old_string === 'string' ? args.old_string
    : typeof args.old_str === 'string' ? args.old_str
    : typeof args.Target === 'string' ? args.Target
    : undefined
  const newText = typeof args.new_string === 'string' ? args.new_string
    : typeof args.new_str === 'string' ? args.new_str
    : typeof args.Replacement === 'string' ? args.Replacement
    : undefined
  if (oldText !== undefined && newText !== undefined) {
    const computed = countLineDiff(oldText, newText)
    return [{
      path,
      changeKind: 'update',
      linesAdded: computed.linesAdded,
      linesRemoved: computed.linesRemoved,
      ...(computed.diff ? { diff: computed.diff } : {}),
    }]
  }

  const content = typeof args.content === 'string' ? args.content
    : typeof args.Content === 'string' ? args.Content
    : typeof args.new_source === 'string' ? args.new_source
    : undefined
  if (lower === 'write' || lower === 'write_file' || lower === 'create_file') {
    const linesAdded = content !== undefined ? (content.length === 0 ? 0 : content.split('\n').length) : undefined
    return [{
      path,
      changeKind: args.overwrite === true ? 'update' : 'add',
      ...(linesAdded !== undefined ? { linesAdded, linesRemoved: 0 } : {}),
    }]
  }

  return [{ path, changeKind: 'update' }]
}

export function parseCommandEnvelope(value: unknown): { output: string; exitCode: number | null } | null {
  if (
    value &&
    typeof value === 'object' &&
    'output' in value &&
    typeof value.output === 'string' &&
    'exitCode' in value &&
    (value.exitCode === null || (typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)))
  ) {
    return { output: value.output, exitCode: value.exitCode }
  }
  return null
}

/** Unwraps shell-result envelopes from Coordinator/Bot tool outputs without rewriting arbitrary JSON stdout. */
export function unwrapChatShellOutput(rawOutput: string | undefined): {
  aggregatedOutput?: string
  exitCode?: number | null
} {
  if (!rawOutput) return {}
  const trimmed = rawOutput.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const cmdRes = parseCommandEnvelope(parsed)
      if (cmdRes) {
        return {
          ...(cmdRes.output ? { aggregatedOutput: truncateMiddle(cmdRes.output, MAX_OUTPUT_CHARS) } : {}),
          exitCode: cmdRes.exitCode,
        }
      }
      const obj = recordOf(parsed)
      const exitCode = validExitCode(obj.exitCode ?? obj.exit_code)
      const stdout = typeof obj.stdout === 'string' ? obj.stdout : undefined
      const stderr = typeof obj.stderr === 'string' ? obj.stderr : undefined
      if (stdout !== undefined || stderr !== undefined) {
        const combined = [stdout, stderr].filter(part => part && part.length > 0).join('\n')
        return {
          ...(combined ? { aggregatedOutput: truncateMiddle(combined, MAX_OUTPUT_CHARS) } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        }
      }
      if (exitCode !== undefined && typeof obj.output === 'string') {
        return {
          ...(obj.output ? { aggregatedOutput: truncateMiddle(obj.output, MAX_OUTPUT_CHARS) } : {}),
          exitCode,
        }
      }
    } catch {
      const fields = previewFields(trimmed)
      const exitCode = validExitCode(fields.exitCode ?? fields.exit_code)
      if (exitCode !== undefined && typeof fields.output === 'string' && fields.output) {
        return {
          aggregatedOutput: truncateMiddle(fields.output, MAX_OUTPUT_CHARS),
          exitCode,
        }
      }
    }
  }
  return { aggregatedOutput: truncateMiddle(rawOutput, MAX_OUTPUT_CHARS) }
}

/** Reads structured Codex/tool outcome statuses (e.g. `apply_patch` `{ status: "failed" | "declined" }`). */
export function structuredOutputStatus(raw: string | undefined): 'running' | 'completed' | 'failed' | 'declined' | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  let statusVal: unknown
  try {
    const parsed: unknown = JSON.parse(trimmed)
    statusVal = recordOf(parsed).status
  } catch {
    statusVal = previewFields(trimmed).status
  }
  if (typeof statusVal !== 'string') return undefined
  const lower = statusVal.trim().toLowerCase()
  if (lower === 'declined' || lower === 'denied' || lower === 'rejected') return 'declined'
  if (lower === 'failed' || lower === 'error') return 'failed'
  if (lower === 'inprogress' || lower === 'in_progress' || lower === 'running') return 'running'
  return undefined
}
