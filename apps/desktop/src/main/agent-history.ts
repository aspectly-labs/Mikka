// Read-only discovery of Claude Code and Codex's own local session files.
// The renderer receives only an opaque source id and parsed session content;
// it never supplies a filesystem path. Nothing here writes to either CLI's directory.

import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import type { AgentHistoryEntry, AgentHistoryMessage, AgentHistoryProvider, AgentHistoryReadResult, AgentHistoryTranscript } from '@mikka/protocol/bridge'

const MAX_FILES = 200
const MAX_BYTES = 5 * 1024 * 1024
const MAX_MESSAGES = 1000
const MAX_TEXT = 20_000
const MAX_TRANSCRIPT_CHARS = 500_000
const SOURCE_ID = /^[a-f0-9]{64}$/

interface SourceFile {
  provider: AgentHistoryProvider
  path: string
  root: string
  base: string
  bytes: number
  mtime: Date
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.slice(0, MAX_TEXT) : null
}
function time(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}
function sourceId(provider: AgentHistoryProvider, path: string): string {
  return createHash('sha256').update(`${provider}\0${path}`).digest('hex')
}
function trimTitle(value: string | null): string | null {
  if (!value) return null
  const oneLine = value.replace(/\s+/g, ' ').trim()
  return oneLine ? oneLine.slice(0, 200) : null
}
function metadataTitle(projectPath: string | null, sessionId: string): string {
  const name = projectPath?.split(/[\\/]/).filter(Boolean).at(-1)
  return (name ?? sessionId).slice(0, 200)
}

function contentText(content: unknown, user: boolean): string | null {
  if (typeof content === 'string') return text(content)
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    const part = record(item)
    if (!part) continue
    const kind = typeof part.type === 'string' ? part.type : ''
    const value = typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : ''
    if (!value) continue
    if (kind === 'text' || kind === 'input_text' || kind === 'output_text' || (user && kind === '')) parts.push(value)
  }
  return text(parts.join('\n'))
}

function toolReferenceText(value: unknown): string | null {
  const items = Array.isArray(value) ? value : [value]
  const names: string[] = []
  for (const item of items) {
    const reference = record(item)
    if (reference?.type !== 'tool_reference') continue
    const name = text(reference.tool_name) ?? text(reference.toolName)
    if (name) names.push(name)
  }
  return names.length ? names.join('\n') : null
}

function toolResultText(content: unknown): string {
  const object = record(content)
  if (object) {
    const references = toolReferenceText(object.tool_references)
    if (references) return references
    if (object.type === 'tool_search_tool_result_error') return text(object.error_code) ?? 'tool search failed'
  }
  if (Array.isArray(content)) {
    const references = toolReferenceText(content)
    if (references) return references
  }
  return contentText(content, false) ?? text(content) ?? ''
}

function parseClaude(lines: string[], fallbackProject: string | null) {
  const messages: AgentHistoryMessage[] = []
  let sessionId: string | null = null
  let projectPath = fallbackProject
  let createdAt: string | null = null
  let updatedAt: string | null = null
  for (const line of lines) {
    let row: unknown
    try { row = JSON.parse(line) } catch { continue }
    const item = record(row)
    if (!item) continue
    sessionId ||= text(item.sessionId) ?? text(item.session_id)
    projectPath = text(item.cwd) ?? projectPath
    const at = time(item.timestamp)
    if (at) {
      createdAt ||= at
      updatedAt = at
    }
    const type = typeof item.type === 'string' ? item.type : ''
    const message = record(item.message)
    if ((type === 'user' || type === 'assistant') && message) {
      const role = type === 'user' ? 'user' as const : 'assistant' as const
      const value = contentText(message.content, role === 'user')
      if (value) messages.push({ role, text: value, at })
      if (Array.isArray(message.content)) {
        for (const rawPart of message.content) {
          const part = record(rawPart)
          if (role === 'assistant' && part?.type === 'tool_use') {
            const name = text(part.name) ?? 'tool'
            messages.push({ role: 'tool', text: text(JSON.stringify(part.input ?? {})) ?? '', at, toolName: name, toolCallId: text(part.id) ?? undefined, toolOutput: false })
          }
          if (role === 'user' && part?.type === 'tool_result') {
            const output = toolResultText(part.content)
            const contentObject = record(part.content)
            const failed = part.is_error === true || part.isError === true || contentObject?.type === 'tool_search_tool_result_error'
            messages.push({ role: 'tool', text: output, at, toolCallId: text(part.tool_use_id) ?? undefined, toolOutput: true, ...(failed ? { toolError: true } : {}) })
          }
        }
      }
    }
  }
  return { sessionId, projectPath, createdAt, updatedAt, messages }
}

function parseCodex(lines: string[], fallbackProject: string | null) {
  const messages: AgentHistoryMessage[] = []
  let sessionId: string | null = null
  let projectPath = fallbackProject
  let createdAt: string | null = null
  let updatedAt: string | null = null
  for (const line of lines) {
    let row: unknown
    try { row = JSON.parse(line) } catch { continue }
    const item = record(row)
    if (!item) continue
    const payload = record(item.payload)
    const at = time(item.timestamp) ?? time(payload?.timestamp)
    if (at) {
      createdAt ||= at
      updatedAt = at
    }
    const itemType = typeof item.type === 'string' ? item.type : ''
    const payloadType = typeof payload?.type === 'string' ? payload.type : ''
    if (itemType === 'session_meta' || payloadType === 'session_meta') {
      sessionId ||= text(payload?.id) ?? text(payload?.session_id)
      projectPath ||= text(payload?.cwd) ?? text(payload?.current_dir)
    }
    if (payload && payloadType === 'message') {
      const roleName = text(payload.role)
      const role = roleName === 'user' ? 'user' as const : roleName === 'assistant' ? 'assistant' as const : null
      if (!role) continue
      const value = contentText(payload.content, role === 'user')
      if (value) messages.push({ role, text: value, at })
    }
    if ((payloadType === 'function_call' || payloadType === 'custom_tool_call' || payloadType === 'local_shell_call') && payload) {
      const name = text(payload.name) ?? payloadType
      const raw = payload.arguments ?? payload.input ?? payload.action ?? {}
      const value = typeof raw === 'string' ? raw : JSON.stringify(raw)
      messages.push({ role: 'tool', text: text(value) ?? '', at, toolName: name, toolCallId: text(payload.call_id) ?? text(payload.id) ?? undefined, toolOutput: false })
    }
    if ((payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output' || payloadType === 'local_shell_call_output') && payload) {
      const raw = payload.output ?? payload.result ?? ''
      const value = typeof raw === 'string' ? raw : JSON.stringify(raw)
      messages.push({ role: 'tool', text: text(value) ?? '', at, toolCallId: text(payload.call_id) ?? text(payload.id) ?? undefined, toolOutput: true })
    }
  }
  return { sessionId, projectPath, createdAt, updatedAt, messages }
}

async function filesIn(root: string, provider: AgentHistoryProvider, depth = 0, base = root): Promise<SourceFile[]> {
  if (depth > 8) return []
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return [] }
  const out: SourceFile[] = []
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...await filesIn(path, provider, depth + 1, base))
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const info = await stat(path)
        if (info.size > 0 && info.size <= MAX_BYTES) out.push({ provider, path, root, base, bytes: info.size, mtime: info.mtime })
      } catch { /* unreadable files are absent from the manifest */ }
    }
  }
  return out
}

async function canonicalSources(home: string): Promise<Map<string, SourceFile>> {
  const roots: [AgentHistoryProvider, string][] = [
    ['claude_code', join(home, '.claude', 'projects')],
    ['codex', join(home, '.codex', 'sessions')],
    ['codex', join(home, '.codex', 'archived_sessions')],
  ]
  const files: SourceFile[] = []
  for (const [provider, root] of roots) files.push(...await filesIn(root, provider))
  files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
  const result = new Map<string, SourceFile>()
  for (const file of files.slice(0, MAX_FILES)) {
    try {
      const actual = await realpath(file.path)
      const allowedRoot = await realpath(file.base)
      if (actual !== allowedRoot && !actual.startsWith(`${allowedRoot}${sep}`)) continue
      result.set(sourceId(file.provider, actual), { ...file, path: actual })
    } catch { /* skip vanished files */ }
  }
  return result
}


function boundedMessages(messages: AgentHistoryMessage[]): { messages: AgentHistoryMessage[]; truncated: boolean } {
  const total = messages.reduce((sum, message) => sum + message.text.length, 0)
  if (total <= MAX_TRANSCRIPT_CHARS) return { messages, truncated: false }
  const firstUserIndex = messages.findIndex(message => message.role === 'user')
  const firstUser = firstUserIndex >= 0 ? messages[firstUserIndex] : null
  const selected: AgentHistoryMessage[] = firstUser ? [firstUser] : []
  let used = firstUser?.text.length ?? 0
  const tail: AgentHistoryMessage[] = []
  for (let index = messages.length - 1; index >= 0; index--) {
    if (index === firstUserIndex) continue
    const message = messages[index]
    if (used + message.text.length > MAX_TRANSCRIPT_CHARS) continue
    tail.unshift(message)
    used += message.text.length
  }
  return { messages: [...selected, ...tail], truncated: true }
}

async function parseSource(file: SourceFile): Promise<AgentHistoryTranscript | null> {
  let raw: string
  try { raw = await readFile(file.path, 'utf8') } catch { return null }
  const lines = raw.split(/\r?\n/).filter(line => line.trim())
  const fallbackProject = file.provider === 'claude_code' ? decodeClaudeProjectPath(basename(file.root)) : null
  const parsed = file.provider === 'claude_code' ? parseClaude(lines, fallbackProject) : parseCodex(lines, fallbackProject)
  const firstUser = parsed.messages.find(message => message.role === 'user')?.text ?? null
  const sessionId = parsed.sessionId ?? basename(file.path, '.jsonl').slice(0, 200)
  if (!sessionId || parsed.messages.length === 0) return null
  const entry: AgentHistoryEntry = {
    sourceId: sourceId(file.provider, file.path),
    provider: file.provider,
    sessionId,
    title: trimTitle(firstUser) ?? sessionId,
    projectPath: parsed.projectPath,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt ?? (Number.isNaN(file.mtime.getTime()) ? null : file.mtime.toISOString()),
    messageCount: parsed.messages.length,
  }
  const capped = parsed.messages.slice(0, MAX_MESSAGES)
  const bounded = boundedMessages(capped)
  return { ...entry, messages: bounded.messages, truncated: parsed.messages.length > MAX_MESSAGES || bounded.truncated }
}

/** Claude encodes a project path as a directory name; keep only a best-effort display fallback. */
function decodeClaudeProjectPath(name: string): string | null {
  // oxlint-disable-next-line no-control-regex -- Local directory names may not carry terminal control bytes.
  if (!name || name.length > 1000 || /[\x00-\x1f\x7f]/.test(name)) return null
  if (!name.startsWith('-')) return null
  return name.replace(/-/g, '/')
}

/** Lists local history newest-first. Corrupt or empty files are omitted, not fatal. */
export async function agentHistory(home = homedir()): Promise<AgentHistoryEntry[]> {
  const sources = await canonicalSources(home)
  const transcripts = await Promise.all([...sources.values()].map(parseSource))
  return transcripts.flatMap(transcript => {
    if (!transcript) return []
    const { messages: _messages, truncated: _truncated, ...entry } = transcript
    return [{ ...entry, title: metadataTitle(entry.projectPath, entry.sessionId) }]
  })
}

/** Reads a file only after rediscovering it in an official history root. */
export async function readAgentHistory(id: unknown, home = homedir()): Promise<AgentHistoryReadResult> {
  if (typeof id !== 'string' || !SOURCE_ID.test(id)) return { status: 'invalid_input' }
  const sources = await canonicalSources(home)
  const file = sources.get(id)
  if (!file) return { status: 'not_found' }
  const transcript = await parseSource(file)
  return transcript ? { status: 'ok', transcript } : { status: 'unreadable' }
}
