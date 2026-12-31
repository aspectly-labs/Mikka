import { runScoped } from './conversation/ids'

/** View helpers for the existing durable run chunk stream; no new session model. */
export function runIsActive(status: string) {
  return ['queued', 'preparing', 'running', 'waiting_input', 'finishing'].includes(status)
}

/** One line about what a finished run did: the report's summary, else the first line of its error. */
export function runSummaryText(run: { report: unknown; error: string | null }): string | null {
  return runSummaryView(run).summary
}

/** Preserve the display fallback while naming its source for proof consumers. */
export function runSummaryView(run: { report: unknown; error: string | null }): { summary: string | null; summarySource: 'report' | 'error' | null } {
  const report = run.report
  if (report && typeof report === 'object' && !Array.isArray(report)) {
    const summary = (report as Record<string, unknown>).summary
    if (typeof summary === 'string' && summary.trim()) return { summary: summary.trim(), summarySource: 'report' }
  }
  const summary = run.error?.split('\n').find(line => line.trim())?.trim() ?? null
  return { summary, summarySource: summary ? 'error' : null }
}

/**
 * What a tool call did, from its harness's tool name (#2937): the thread names a call by its kind and target
 * (「已读取 a.ts」) instead of parsing a summary. Unknown tools, MCP tools included, are `other`.
 */
export type ThreadStepKind = 'read' | 'search' | 'shell' | 'edit' | 'web' | 'delegate' | 'todo' | 'other'

/** Claude Code's, Codex's and Cursor's (ACP `kind`) tool names by kind; matched without case. */
const STEP_KINDS: Record<Exclude<ThreadStepKind, 'other'>, readonly string[]> = {
  read: ['read', 'notebookread', 'read_file', 'view', 'cat'],
  search: ['grep', 'glob', 'ls', 'search', 'find', 'file_search', 'codebase_search', 'list_dir'],
  shell: ['bash', 'shell', 'execute', 'exec_command', 'execute_command', 'local_shell', 'run_command', 'terminal'],
  edit: ['edit', 'multiedit', 'write', 'notebookedit', 'apply_patch', 'delete', 'move', 'write_file', 'edit_file', 'str_replace'],
  web: ['webfetch', 'websearch', 'web_search', 'fetch'],
  delegate: ['task', 'agent', 'dispatch_run', 'dispatch_bot_computer', 'dispatch_factory_run', 'dispatch_factory_task'],
  todo: ['todowrite', 'update_plan', 'taskcreate', 'taskupdate', 'create_issue', 'update_issue'],
}
const STEP_KIND_OF = new Map(Object.entries(STEP_KINDS).flatMap(([kind, names]) => names.map(name => [name, kind as ThreadStepKind])))

/** A tool name's kind (#2937). */
export function threadStepKind(name: string): ThreadStepKind {
  return STEP_KIND_OF.get(name.toLowerCase()) ?? 'other'
}

/** Codex records its combined output and exit code in a single result. */
export function commandResult(value: unknown) {
  if (value && typeof value === 'object' && 'output' in value && typeof value.output === 'string'
    && 'exitCode' in value && (value.exitCode === null || (typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)))) {
    return { output: value.output, exitCode: value.exitCode }
  }
  return null
}

/**
 * A thread's chunks across its runs (R-81: an ended thread runs again in the same thread), as the conversation layer
 * keys them (lib/conversation/ids.ts): every chunk gets an id scoped to its run, from the first run on, so a second run
 * never renames the first one's ids. Stored chunks are not rewritten; the scope is added when they are read, and is
 * idempotent. A chunk with no id of its own (a stage, an error, a data part) gets `<runId>:#<seq>`, which also tells
 * the fold which run it belongs to.
 */
export function chainChunks<T extends { runId: string; chunk: Record<string, unknown>; at: Date | string; seq?: number }>(rows: readonly T[]): { chunk: Record<string, unknown>; at: T['at']; copied?: true }[] {
  const seen = new Map<string, number>()
  return rows.map(({ runId, chunk, at, seq }) => {
    const index = seen.get(runId) ?? 0
    seen.set(runId, index + 1)
    const scoped: Record<string, unknown> = chunk.type === 'data-plan-delta'
      ? { type: chunk.type, id: chunk.id, delta: chunk.data }
      : { ...chunk }
    if (chunk.toolCallId !== undefined) scoped.toolCallId = runScoped(runId, String(chunk.toolCallId))
    if (chunk.id !== undefined) scoped.id = runScoped(runId, String(chunk.id))
    else if (chunk.toolCallId === undefined) scoped.id = runScoped(runId, `#${seq ?? index}`)
    // A fork scopes inherited chunks to its new run, but its model did not
    // write that text. Only the host-assigned sequence establishes the copy.
    return { at, chunk: scoped, ...(seq !== undefined && seq < 0 ? { copied: true as const } : {}) }
  })
}

export type ThreadQuestionAnswer = { id: string; question: string }
