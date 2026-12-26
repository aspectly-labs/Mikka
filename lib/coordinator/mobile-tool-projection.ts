// Codex Electron 1:1 Tool-Use projection for Bot chats (/api/mobile/chat) and
// Agent threads (/api/mobile/threads/[id]). Pure, non-mutating, backward-compatible
// with legacy ThreadStep fields, and bounded by length only (no regex secret masking
// or UUID scrubbing — mirrors Codex Electron, Cursor, and Claude Desktop).
import type { ChatItem, ChatTool } from '@/lib/coordinator/context'
import { toolFailure } from '@/lib/coordinator/tool-activity'
import { previewFields } from '@/lib/coordinator/tool-detail'
import type { ThreadItem, ThreadStep } from '@/lib/issue-run-conversation'
import { AGENT_NAMES, buildCompactDetail, classifyToolSemantics, effectiveArgs, isDeclinedError, WEB_NAMES, type CodexAgentAction, type CodexToolKind, type ToolClassification } from './mobile-tool-classify'
import { extractCwd, extractRawShellCommand, isShellToolName, type CodexCommandAction } from './mobile-tool-shell'
import { EDIT_NAMES, MAX_ERROR_CHARS, MAX_OUTPUT_CHARS, nonEmptyString, parseBoundedPayload, parseCommandEnvelope, parseRawJson, recordOf, resolveTiming, structuredOutputStatus, truncateEnd, truncateMiddle, unwrapChatShellOutput, validExitCode, validTimestampMs, type CodexFileChange, type CodexFileChangeKind } from './mobile-tool-values'

export { classifyShellCommand } from './mobile-tool-shell'

type CodexToolStatus = 'running' | 'completed' | 'failed' | 'declined'
type CodexToolProjectionFields = {
  codexKind: CodexToolKind; codexStatus: CodexToolStatus; interrupted?: true
  command?: string; cwd?: string; commandActions?: CodexCommandAction[]
  exitCode?: number | null; aggregatedOutput?: string
  durationMs?: number; startedAtMs?: number; completedAtMs?: number
  path?: string; query?: string; url?: string
  fileChange?: CodexFileChange; fileChanges?: CodexFileChange[]
  server?: string; tool?: string; agentAction?: CodexAgentAction; targetThreadId?: string
  arguments?: unknown; result?: unknown; error?: string; detail?: string
}
type MobileChatTool = ChatTool & CodexToolProjectionFields & { kind: CodexToolKind; status: CodexToolStatus }
type MobileThreadStep = ThreadStep & Omit<CodexToolProjectionFields, 'detail'>
export type MobileThreadItem =
  | Exclude<ThreadItem, { kind: 'steps' }>
  | (Omit<Extract<ThreadItem, { kind: 'steps' }>, 'steps'> & { steps: MobileThreadStep[] })

export type ThreadStepChunkContext = {
  startedAtMs?: number; completedAtMs?: number; cwd?: string; rawInput?: unknown
  rawCommand?: string; errorText?: string; toolName?: string; fileChangeEvents?: CodexFileChange[]
}
export type EnrichMobileThreadOptions = { active?: boolean; contextByCallId?: ReadonlyMap<string, ThreadStepChunkContext> }

function stepRawOutput(step: Pick<ThreadStep, 'output' | 'exitCode'>): string | undefined {
  if (!step.output || step.exitCode === undefined) return step.output
  try { return parseCommandEnvelope(JSON.parse(step.output))?.output ?? step.output }
  catch { return step.output }
}

function resolveCodexStatus(opts: {
  running: boolean; interrupted: boolean; outStatus?: CodexToolStatus; failed: boolean; declined: boolean
}): { codexStatus: CodexToolStatus; interrupted?: true } {
  if (opts.running) return opts.interrupted ? { codexStatus: 'declined', interrupted: true } : { codexStatus: 'running' }
  if (opts.outStatus === 'declined') return { codexStatus: 'declined' }
  if (opts.outStatus === 'failed' || opts.failed) return { codexStatus: opts.declined ? 'declined' : 'failed' }
  return { codexStatus: 'completed' }
}

function assembleProjectionFields(
  cls: ToolClassification,
  meta: {
    codexStatus: CodexToolStatus; interrupted?: true; exitCode?: number | null; aggregatedOutput?: string
    timing: { startedAtMs?: number; completedAtMs?: number; durationMs?: number }
    rawArgs?: unknown; rawResult?: unknown; errorSource?: string
  },
): Omit<CodexToolProjectionFields, 'detail'> {
  const failed = meta.codexStatus === 'failed' || meta.codexStatus === 'declined'
  const fileChange = cls.fileChanges?.[0]
  const parsedArguments = meta.rawArgs !== undefined ? parseBoundedPayload(meta.rawArgs) : undefined
  const parsedResult = !failed && meta.rawResult !== undefined ? parseBoundedPayload(meta.rawResult) : undefined
  const error = failed
    ? nonEmptyString(meta.errorSource ?? (typeof meta.exitCode === 'number' && meta.exitCode !== 0 ? `Exit code ${meta.exitCode}` : undefined), MAX_ERROR_CHARS, false)
    : undefined
  return {
    codexKind: cls.codexKind, codexStatus: meta.codexStatus, ...meta.timing,
    ...(meta.interrupted ? { interrupted: meta.interrupted } : {}),
    ...(cls.command ? { command: cls.command } : {}),
    ...(cls.cwd ? { cwd: cls.cwd } : {}),
    ...(cls.commandActions?.length ? { commandActions: cls.commandActions } : {}),
    ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
    ...(meta.aggregatedOutput !== undefined ? { aggregatedOutput: meta.aggregatedOutput } : {}),
    ...(cls.path ? { path: cls.path } : {}),
    ...(cls.query ? { query: cls.query } : {}),
    ...(cls.url ? { url: cls.url } : {}),
    ...(fileChange ? { fileChange } : {}),
    ...(cls.fileChanges?.length ? { fileChanges: cls.fileChanges } : {}),
    ...(cls.server ? { server: cls.server } : {}),
    ...(cls.mcpTool ? { tool: cls.mcpTool } : {}),
    ...(cls.agentAction ? { agentAction: cls.agentAction } : {}),
    ...(cls.targetThreadId ? { targetThreadId: cls.targetThreadId } : {}),
    ...(parsedArguments !== undefined ? { arguments: parsedArguments } : {}),
    ...(parsedResult !== undefined ? { result: parsedResult } : {}),
    ...(error ? { error } : {}),
  }
}

/** Extracts per-call timestamps, shell `cwd`, complete input, `errorText`, and Codex `data-file-change` events from run chunks. */
export function extractThreadStepContext(chunks: readonly { chunk: Record<string, unknown>; at: Date | string | number }[]): Map<string, ThreadStepChunkContext> {
  const map = new Map<string, ThreadStepChunkContext>()
  let lastPatchCallId: string | null = null
  for (const row of chunks) {
    const chunk = row.chunk
    const type = chunk?.type
    if (typeof type !== 'string') continue
    if (type === 'data-file-change' && lastPatchCallId !== null) {
      const data = recordOf(chunk.data)
      const filePath = nonEmptyString(data.path, 400, false)
      const target = filePath ? map.get(lastPatchCallId) : undefined
      if (filePath && target) {
        const change = typeof data.change === 'string' ? data.change.toLowerCase() : ''
        const changeKind: CodexFileChangeKind = change === 'added' || change === 'add' ? 'add' : change === 'deleted' || change === 'delete' ? 'delete' : 'update'
        ;(target.fileChangeEvents ??= []).push({ path: filePath, changeKind })
      }
      continue
    }
    if (chunk.toolCallId === undefined) { lastPatchCallId = null; continue }
    const callId = String(chunk.toolCallId)
    const atMs = validTimestampMs(row.at)
    let entry = map.get(callId)
    if (!entry) { entry = {}; map.set(callId, entry) }
    if (type === 'tool-input-start' || type === 'tool-input-available' || type === 'tool-input-error') {
      lastPatchCallId = null
      if (entry.startedAtMs === undefined && atMs !== undefined) entry.startedAtMs = atMs
      if (typeof chunk.toolName === 'string' && chunk.toolName.trim()) entry.toolName = chunk.toolName.trim()
      if (chunk.input !== undefined) {
        entry.rawInput = chunk.input
        const rec = recordOf(chunk.input)
        entry.cwd = extractCwd(rec) ?? entry.cwd
        entry.rawCommand = extractRawShellCommand(rec) ?? entry.rawCommand
      }
      if (type === 'tool-input-error' && typeof chunk.errorText === 'string' && chunk.errorText.trim()) {
        entry.errorText = truncateEnd(chunk.errorText.trim(), MAX_ERROR_CHARS)
        if (atMs !== undefined) entry.completedAtMs = atMs
      }
    } else if (type === 'tool-output-available' || type === 'tool-output-error') {
      if (atMs !== undefined) entry.completedAtMs = atMs
      if (type === 'tool-output-error' && typeof chunk.errorText === 'string' && chunk.errorText.trim()) {
        entry.errorText = truncateEnd(chunk.errorText.trim(), MAX_ERROR_CHARS)
      }
      lastPatchCallId = type === 'tool-output-available' && EDIT_NAMES.has((entry.toolName ?? '').toLowerCase()) ? callId : null
    } else {
      lastPatchCallId = null
    }
  }
  return map
}

/** Enriches one Coordinator/Bot ChatTool into the Codex Electron 1:1 mobile wire projection. */
export function enrichMobileChatTool(
  tool: ChatTool & { startedAtMs?: unknown; completedAtMs?: unknown; durationMs?: unknown; ms?: unknown },
  opts: { itemStopped?: boolean } = {},
): MobileChatTool {
  const { startedAtMs: rawStart, completedAtMs: rawEnd, durationMs: rawDuration, ms: rawMs, ...baseTool } = tool
  const rawInputSource = parseRawJson(baseTool.input)
  const inputFields = recordOf(rawInputSource)
  const args = effectiveArgs(baseTool.name, inputFields)
  const outputFields = previewFields(baseTool.output)
  const lower = baseTool.name.toLowerCase()
  const explicitShell = isShellToolName(lower)
  const rawShellCmd = explicitShell
    ? extractRawShellCommand(args, undefined, true)
    : !EDIT_NAMES.has(lower) && !AGENT_NAMES.has(lower) && !WEB_NAMES.has(lower) ? extractRawShellCommand(args, undefined, false) : undefined
  const isShellDerived = explicitShell || Boolean(rawShellCmd)
  const cls = classifyToolSemantics({
    name: baseTool.name, inputFields, args,
    rawInputText: typeof rawInputSource === 'string' ? rawInputSource : undefined,
    rawOutput: baseTool.output, outputFields: () => outputFields,
    rawShellCmd, isShell: explicitShell, cwd: extractCwd(args), target: baseTool.target,
  })
  const { aggregatedOutput, exitCode } = isShellDerived
    ? unwrapChatShellOutput(baseTool.output)
    : { aggregatedOutput: undefined, exitCode: validExitCode(outputFields.exitCode ?? outputFields.exit_code) }
  const failure = toolFailure(baseTool)
  const rawErrorText = baseTool.errorCode && baseTool.errorDetail
    ? `${baseTool.errorCode} (${baseTool.errorDetail})`
    : baseTool.errorCode ?? failure.reason ?? (baseTool.state === 'error' ? nonEmptyString(baseTool.output, MAX_ERROR_CHARS, false) : undefined)
  const { codexStatus, interrupted } = resolveCodexStatus({
    running: baseTool.state === 'running',
    interrupted: Boolean(opts.itemStopped),
    outStatus: lower === 'apply_patch' ? structuredOutputStatus(baseTool.output) : undefined,
    failed: baseTool.state === 'error' || failure.failed || (typeof exitCode === 'number' && exitCode !== 0),
    declined: isDeclinedError(baseTool.errorCode, baseTool.errorDetail, rawErrorText),
  })
  const fields = assembleProjectionFields(cls, {
    codexStatus, interrupted, exitCode, aggregatedOutput,
    timing: resolveTiming({ startedAtMs: rawStart, completedAtMs: rawEnd, durationMs: rawDuration, ms: rawMs }),
    rawArgs: isShellDerived ? undefined : baseTool.input,
    rawResult: isShellDerived ? undefined : baseTool.output,
    errorSource: rawErrorText,
  })
  const detail = buildCompactDetail(cls.codexKind, {
    command: cls.command, path: cls.path, query: cls.query, url: cls.url,
    quote: baseTool.quote, target: baseTool.target, server: cls.server, tool: cls.mcpTool, fileChange: fields.fileChange,
  })
  return { ...baseTool, ...fields, kind: cls.codexKind, status: codexStatus, ...(detail ? { detail } : {}) }
}

/** Enriches all `activity.tools[]` across `/api/mobile/chat` items without mutating cached rows. */
export function enrichMobileChatItems<T extends ChatItem>(items: readonly T[]): T[] {
  return items.map(item => !item.activity?.tools?.length ? item : {
    ...item,
    activity: { ...item.activity, tools: item.activity.tools.map(tool => enrichMobileChatTool(tool, { itemStopped: item.stopped === true })) },
  })
}

/** Enriches one Agent ThreadStep with additive Codex Electron 1:1 fields while preserving legacy fields. */
export function enrichMobileThreadStep(step: ThreadStep, opts: { active?: boolean; context?: ThreadStepChunkContext } = {}): MobileThreadStep {
  const ctx = opts.context
  const rawInputSource = ctx?.rawInput !== undefined ? ctx.rawInput : parseRawJson(step.input)
  const inputFields = recordOf(rawInputSource)
  const args = effectiveArgs(step.name, inputFields)
  const lower = step.name.toLowerCase()
  const isShellStep = step.kind === 'shell' || isShellToolName(lower) || Boolean(step.command)
  const cls = classifyToolSemantics({
    name: step.name, inputFields, args,
    rawInputText: typeof rawInputSource === 'string' ? rawInputSource : undefined,
    rawOutput: step.output, outputFields: () => (step.output ? previewFields(step.output) : {}),
    rawShellCmd: isShellStep ? extractRawShellCommand(args, ctx?.rawCommand ?? step.command, true) : undefined,
    isShell: isShellStep, cwd: extractCwd(args, ctx?.cwd),
    target: step.target, scope: step.scope, stepKind: step.kind, fileChangeEvents: ctx?.fileChangeEvents,
  })
  const rawOutput = stepRawOutput(step)
  const exitCode = step.exitCode
  const aggregatedOutput = isShellStep && rawOutput ? truncateMiddle(rawOutput, MAX_OUTPUT_CHARS) : undefined
  const failureText = ctx?.errorText ?? (isShellStep ? aggregatedOutput : rawOutput)
  const { codexStatus, interrupted } = resolveCodexStatus({
    running: step.status === 'running',
    interrupted: opts.active === false,
    outStatus: lower === 'apply_patch' ? structuredOutputStatus(rawOutput) : undefined,
    failed: Boolean(step.failed || step.status === 'failed' || (typeof exitCode === 'number' && exitCode !== 0) || ctx?.errorText),
    declined: isDeclinedError(undefined, undefined, failureText),
  })
  const fields = assembleProjectionFields(cls, {
    codexStatus, interrupted, exitCode, aggregatedOutput,
    timing: resolveTiming({ startedAtMs: ctx?.startedAtMs, completedAtMs: ctx?.completedAtMs, ms: step.ms }),
    rawArgs: isShellStep ? undefined : rawInputSource,
    rawResult: isShellStep ? undefined : rawOutput,
    errorSource: failureText,
  })
  const detail = buildCompactDetail(cls.codexKind, {
    command: cls.command, path: cls.path, query: cls.query, url: cls.url,
    target: step.target, server: cls.server, tool: cls.mcpTool, fileChange: fields.fileChange, fallbackDetail: step.detail,
  }) ?? step.detail
  return { ...step, ...fields, detail }
}

/** Enriches all `steps` items in `/api/mobile/threads/[id]` without mutating shared objects. */
export function enrichMobileThreadItems(items: readonly ThreadItem[], opts: EnrichMobileThreadOptions = {}): MobileThreadItem[] {
  return items.map(item => item.kind === 'steps'
    ? { ...item, steps: item.steps.map(step => enrichMobileThreadStep(step, { active: opts.active, context: opts.contextByCallId?.get(step.id) })) }
    : item)
}
