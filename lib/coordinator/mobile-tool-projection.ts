// Codex Electron 1:1 Tool-Use projection for Bot chats (/api/mobile/chat) and
// Agent threads (/api/mobile/threads/[id]). Pure, non-mutating, backward-compatible
// with legacy ThreadStep fields, and bounded by length only (no regex secret masking
// or UUID scrubbing — mirrors Codex Electron, Cursor, and Claude Desktop).
import type { ChatItem, ChatTool } from '@/lib/coordinator/context'
import { toolFailure } from '@/lib/coordinator/tool-activity'
import { previewFields } from '@/lib/coordinator/tool-detail'
import type { ThreadItem, ThreadStep } from '@/lib/issue-run-conversation'
import {
  AGENT_NAMES,
  buildCompactDetail,
  classifyToolSemantics,
  effectiveArgs,
  isDeclinedError,
  WEB_NAMES,
  type CodexAgentAction,
  type CodexToolKind,
  type ToolClassification,
} from './mobile-tool-classify'
import {
  classifyShellCommand,
  extractCwd,
  extractRawShellCommand,
  isShellToolName,
  type CodexCommandAction,
} from './mobile-tool-shell'
import {
  EDIT_NAMES,
  MAX_ERROR_CHARS,
  MAX_OUTPUT_CHARS,
  nonEmptyString,
  parseBoundedPayload,
  parseCommandEnvelope,
  parseRawJson,
  recordOf,
  resolveTiming,
  structuredOutputStatus,
  truncateEnd,
  truncateMiddle,
  unwrapChatShellOutput,
  validExitCode,
  validTimestampMs,
  type CodexFileChange,
  type CodexFileChangeKind,
} from './mobile-tool-values'

export { classifyShellCommand } from './mobile-tool-shell'
export type { CodexAgentAction, CodexToolKind } from './mobile-tool-classify'
export type { CodexFileChange, CodexFileChangeKind } from './mobile-tool-values'

export type CodexToolStatus = 'running' | 'completed' | 'failed' | 'declined'

export type CodexToolProjectionFields = {
  /** Codex 1:1 tool category for rendering & exploration coalescing. */
  codexKind: CodexToolKind
  /** Codex lifecycle status (`running` while active; `declined` when denied or interrupted mid-call). */
  codexStatus: CodexToolStatus
  /** True when the turn/run was stopped while this tool was in progress. */
  interrupted?: true
  /** Verbatim command with shell wrapper (`/bin/zsh -lc '...'`) stripped; no secret/UUID redaction. */
  command?: string
  /** Working directory for shell/exec commands when provided in tool input or leading `cd`. */
  cwd?: string
  /** Codex `CommandAction[]` parsed from shell commands (`read` / `listFiles` / `search` / `unknown`). */
  commandActions?: CodexCommandAction[]
  /** Exit code for shell/exec commands (`0` success, non-zero failure, `null` when unknown/signaled). */
  exitCode?: number | null
  /** Bounded raw stdout/stderr output (unwrapped once from `{ output, exitCode }`; no regex redaction). */
  aggregatedOutput?: string
  /** Execution duration in milliseconds when recorded or derived from timestamps. */
  durationMs?: number
  /** Epoch ms when the tool call started (consistent with `durationMs` when both exist). */
  startedAtMs?: number
  /** Epoch ms when the tool call finished. */
  completedAtMs?: number
  /** Primary file path (`read` / `listFiles` / `search` / `edit`). */
  path?: string
  /** Search query / pattern (`search` / `web`). */
  query?: string
  /** Web URL (`web`). */
  url?: string
  /** Primary file change summary (`edit`). */
  fileChange?: CodexFileChange
  /** All file changes for multi-file patches such as `apply_patch` (`edit`). */
  fileChanges?: CodexFileChange[]
  /** MCP server / connector / namespace name (`mcp`). */
  server?: string
  /** MCP / dynamic tool operation name (`mcp`). */
  tool?: string
  /** Subagent / dispatch action verb (`agent`). */
  agentAction?: CodexAgentAction
  /** Dispatched / target thread run ID (`agent`, verbatim UUID — never scrubbed). */
  targetThreadId?: string
  /** Bounded raw arguments for expandable MCP/agent/tool cards (no regex redaction). */
  arguments?: unknown
  /** Bounded raw result payload for expandable MCP/agent/tool cards (no regex redaction). */
  result?: unknown
  /** Error message or code when the tool failed or was declined (no regex redaction). */
  error?: string
  /** Compact 1-line human detail / subject fallback (no regex redaction). */
  detail?: string
}

/**
 * `/api/mobile/chat` tool entry: `ChatTool` had no prior `kind` or `status`, so both
 * `kind`/`status` and `codexKind`/`codexStatus` are additive and identical.
 */
export type MobileChatTool = ChatTool &
  CodexToolProjectionFields & {
    kind: CodexToolKind
    status: CodexToolStatus
  }

/**
 * `/api/mobile/threads/[id]` step entry: preserves legacy `ThreadStep.kind` (`shell`, `read`, …)
 * and `ThreadStep.status` (`running`, `ok`, `failed`) for installed clients while adding Codex
 * 1:1 fields (`codexKind`, `codexStatus`, `commandActions`, `aggregatedOutput`, `fileChanges`, …).
 */
export type MobileThreadStep = ThreadStep & Omit<CodexToolProjectionFields, 'detail'>

export type MobileThreadItem =
  | Exclude<ThreadItem, { kind: 'steps' }>
  | (Omit<Extract<ThreadItem, { kind: 'steps' }>, 'steps'> & { steps: MobileThreadStep[] })

export type ThreadStepChunkContext = {
  startedAtMs?: number
  completedAtMs?: number
  cwd?: string
  rawInput?: unknown
  rawCommand?: string
  errorText?: string
  toolName?: string
  fileChangeEvents?: CodexFileChange[]
}

export type EnrichMobileThreadOptions = {
  /** Whether the thread's latest run is currently active; steps still running on an ended run are marked interrupted. */
  active?: boolean
  /** Per-toolCallId metadata extracted from raw run chunks (`extractThreadStepContext`). */
  contextByCallId?: ReadonlyMap<string, ThreadStepChunkContext>
}

/** Strips outer shell invocation wrappers such as `/bin/zsh -lc '...'` without redacting content. */
export function unwrapShellCommand(raw: string): string {
  return classifyShellCommand(raw).command
}

/** Unwraps Codex `{ output, exitCode }` envelope once when `step.exitCode` is recorded. */
function stepRawOutput(step: Pick<ThreadStep, 'output' | 'exitCode'>): string | undefined {
  const output = step.output
  if (!output || step.exitCode === undefined) return output
  try {
    return parseCommandEnvelope(JSON.parse(output))?.output ?? output
  } catch {
    return output
  }
}

function assembleProjectionFields(
  cls: ToolClassification,
  meta: {
    codexStatus: CodexToolStatus
    interrupted?: true
    exitCode?: number | null
    aggregatedOutput?: string
    timing: { startedAtMs?: number; completedAtMs?: number; durationMs?: number }
    parsedArguments?: unknown
    parsedResult?: unknown
    error?: string
  },
): Omit<CodexToolProjectionFields, 'detail'> {
  const fileChange = cls.fileChanges?.[0]
  return {
    codexKind: cls.codexKind,
    codexStatus: meta.codexStatus,
    ...(meta.interrupted ? { interrupted: meta.interrupted } : {}),
    ...(cls.command ? { command: cls.command } : {}),
    ...(cls.cwd ? { cwd: cls.cwd } : {}),
    ...(cls.commandActions?.length ? { commandActions: cls.commandActions } : {}),
    ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
    ...(meta.aggregatedOutput !== undefined ? { aggregatedOutput: meta.aggregatedOutput } : {}),
    ...meta.timing,
    ...(cls.path ? { path: cls.path } : {}),
    ...(cls.query ? { query: cls.query } : {}),
    ...(cls.url ? { url: cls.url } : {}),
    ...(fileChange ? { fileChange } : {}),
    ...(cls.fileChanges && cls.fileChanges.length > 0 ? { fileChanges: cls.fileChanges } : {}),
    ...(cls.server ? { server: cls.server } : {}),
    ...(cls.mcpTool ? { tool: cls.mcpTool } : {}),
    ...(cls.agentAction ? { agentAction: cls.agentAction } : {}),
    ...(cls.targetThreadId ? { targetThreadId: cls.targetThreadId } : {}),
    ...(meta.parsedArguments !== undefined ? { arguments: meta.parsedArguments } : {}),
    ...(meta.parsedResult !== undefined ? { result: meta.parsedResult } : {}),
    ...(meta.error ? { error: meta.error } : {}),
  }
}

/**
 * Extracts per-call timestamps (`startedAtMs`, `completedAtMs`), shell `cwd`,
 * complete input (for edit diff stats / `cwd`), `errorText`, and Codex adapter
 * `data-file-change` events from scoped run chunks.
 */
export function extractThreadStepContext(
  chunks: readonly { chunk: Record<string, unknown>; at: Date | string | number }[],
): Map<string, ThreadStepChunkContext> {
  const map = new Map<string, ThreadStepChunkContext>()
  let lastPatchCallId: string | null = null

  for (const row of chunks) {
    const chunk = row.chunk
    const type = chunk?.type
    if (typeof type !== 'string') continue

    if (type === 'data-file-change' && lastPatchCallId !== null) {
      const data = recordOf(chunk.data)
      const filePath = nonEmptyString(data.path, 400, false)
      if (filePath) {
        const change = typeof data.change === 'string' ? data.change.toLowerCase() : ''
        const changeKind: CodexFileChangeKind = change === 'added' || change === 'add'
          ? 'add'
          : change === 'deleted' || change === 'delete'
            ? 'delete'
            : 'update'
        const target = map.get(lastPatchCallId)
        if (target) {
          target.fileChangeEvents ??= []
          target.fileChangeEvents.push({ path: filePath, changeKind })
        }
      }
      continue
    }

    if (chunk.toolCallId === undefined) {
      lastPatchCallId = null
      continue
    }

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
        const cwd = extractCwd(rec)
        if (cwd) entry.cwd = cwd
        const cmd = extractRawShellCommand(rec)
        if (cmd) entry.rawCommand = cmd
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
    : (!EDIT_NAMES.has(lower) && !AGENT_NAMES.has(lower) && !WEB_NAMES.has(lower) ? extractRawShellCommand(args, undefined, false) : undefined)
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
  const outStatus = lower === 'apply_patch' ? structuredOutputStatus(baseTool.output) : undefined
  const rawErrorText = baseTool.errorCode && baseTool.errorDetail
    ? `${baseTool.errorCode} (${baseTool.errorDetail})`
    : baseTool.errorCode ?? failure.reason ?? (baseTool.state === 'error' ? nonEmptyString(baseTool.output, MAX_ERROR_CHARS, false) : undefined)

  let status: CodexToolStatus
  let interrupted: true | undefined
  if (baseTool.state === 'running') {
    status = opts.itemStopped ? 'declined' : 'running'
    if (opts.itemStopped) interrupted = true
  } else if (outStatus === 'declined') {
    status = 'declined'
  } else if (baseTool.state === 'error' || failure.failed || (typeof exitCode === 'number' && exitCode !== 0) || outStatus === 'failed') {
    status = isDeclinedError(baseTool.errorCode, baseTool.errorDetail, rawErrorText) ? 'declined' : 'failed'
  } else {
    status = 'completed'
  }

  const fields = assembleProjectionFields(cls, {
    codexStatus: status, interrupted, exitCode, aggregatedOutput,
    timing: resolveTiming({ startedAtMs: rawStart, completedAtMs: rawEnd, durationMs: rawDuration, ms: rawMs }),
    parsedArguments: !isShellDerived ? parseBoundedPayload(baseTool.input) : undefined,
    parsedResult: !isShellDerived && status !== 'failed' && status !== 'declined' ? parseBoundedPayload(baseTool.output) : undefined,
    error: status === 'failed' || status === 'declined'
      ? nonEmptyString(rawErrorText ?? (typeof exitCode === 'number' && exitCode !== 0 ? `Exit code ${exitCode}` : undefined), MAX_ERROR_CHARS, false)
      : undefined,
  })
  const detail = buildCompactDetail(cls.codexKind, {
    command: cls.command, path: cls.path, query: cls.query, url: cls.url,
    quote: baseTool.quote, target: baseTool.target, server: cls.server, tool: cls.mcpTool, fileChange: fields.fileChange,
  })

  return { ...baseTool, ...fields, kind: cls.codexKind, status, ...(detail ? { detail } : {}) }
}

/** Enriches all `activity.tools[]` across `/api/mobile/chat` items without mutating cached rows. */
export function enrichMobileChatItems<T extends ChatItem>(items: readonly T[]): T[] {
  return items.map(item => {
    if (!item.activity?.tools?.length) return item
    return {
      ...item,
      activity: {
        ...item.activity,
        tools: item.activity.tools.map(tool => enrichMobileChatTool(tool, { itemStopped: item.stopped === true })),
      },
    }
  })
}

/**
 * Enriches one Agent ThreadStep with additive Codex Electron 1:1 fields (`codexKind`,
 * `codexStatus`, `commandActions`, `aggregatedOutput`, `fileChanges`, timing, …) while
 * preserving legacy `step.kind` and `step.status` for installed clients.
 */
export function enrichMobileThreadStep(
  step: ThreadStep,
  opts: { active?: boolean; context?: ThreadStepChunkContext } = {},
): MobileThreadStep {
  const ctx = opts.context
  // Prefer complete chunk input before display truncation so edit diffs past 1024 chars compute accurately.
  const rawInputSource = ctx?.rawInput !== undefined ? ctx.rawInput : parseRawJson(step.input)
  const inputFields = recordOf(rawInputSource)
  const args = effectiveArgs(step.name, inputFields)
  const lower = step.name.toLowerCase()

  const isShellStep = step.kind === 'shell' || isShellToolName(lower) || Boolean(step.command)
  const rawShellCmd = isShellStep ? extractRawShellCommand(args, ctx?.rawCommand ?? step.command, true) : undefined

  const cls = classifyToolSemantics({
    name: step.name, inputFields, args,
    rawInputText: typeof rawInputSource === 'string' ? rawInputSource : undefined,
    rawOutput: step.output, outputFields: () => (step.output ? previewFields(step.output) : {}),
    rawShellCmd, isShell: isShellStep, cwd: extractCwd(args, ctx?.cwd),
    target: step.target, scope: step.scope, stepKind: step.kind, fileChangeEvents: ctx?.fileChangeEvents,
  })

  // Unwrap Codex `{ output, exitCode }` envelope once; never re-parse raw command stdout as a wrapper.
  const rawOutput = stepRawOutput(step)
  const exitCode = step.exitCode
  const aggregatedOutput = isShellStep && rawOutput !== undefined && rawOutput.length > 0
    ? truncateMiddle(rawOutput, MAX_OUTPUT_CHARS)
    : undefined

  const outStatus = lower === 'apply_patch' ? structuredOutputStatus(rawOutput) : undefined
  const hasFailed = step.failed || step.status === 'failed' || (typeof exitCode === 'number' && exitCode !== 0) || Boolean(ctx?.errorText)

  let codexStatus: CodexToolStatus
  let interrupted: true | undefined
  if (step.status === 'running') {
    codexStatus = opts.active === false ? 'declined' : 'running'
    if (opts.active === false) interrupted = true
  } else if (outStatus === 'declined') {
    codexStatus = 'declined'
  } else if (outStatus === 'failed' || hasFailed) {
    const failureText = ctx?.errorText ?? (isShellStep ? aggregatedOutput : rawOutput)
    codexStatus = isDeclinedError(undefined, undefined, failureText) ? 'declined' : 'failed'
  } else {
    codexStatus = 'completed'
  }

  const fields = assembleProjectionFields(cls, {
    codexStatus, interrupted, exitCode, aggregatedOutput,
    timing: resolveTiming({ startedAtMs: ctx?.startedAtMs, completedAtMs: ctx?.completedAtMs, ms: step.ms }),
    parsedArguments: !isShellStep ? parseBoundedPayload(rawInputSource) : undefined,
    parsedResult: !isShellStep && codexStatus !== 'failed' && codexStatus !== 'declined' ? parseBoundedPayload(rawOutput) : undefined,
    error: codexStatus === 'failed' || codexStatus === 'declined'
      ? nonEmptyString(
          ctx?.errorText ?? (isShellStep ? aggregatedOutput : rawOutput) ?? (typeof exitCode === 'number' && exitCode !== 0 ? `Exit code ${exitCode}` : undefined),
          MAX_ERROR_CHARS,
          false,
        )
      : undefined,
  })
  const detail = buildCompactDetail(cls.codexKind, {
    command: cls.command, path: cls.path, query: cls.query, url: cls.url,
    target: step.target, server: cls.server, tool: cls.mcpTool, fileChange: fields.fileChange, fallbackDetail: step.detail,
  }) ?? step.detail

  return { ...step, ...fields, detail }
}

/** Enriches all `steps` items in `/api/mobile/threads/[id]` without mutating shared objects. */
export function enrichMobileThreadItems(
  items: readonly ThreadItem[],
  opts: EnrichMobileThreadOptions = {},
): MobileThreadItem[] {
  return items.map(item => item.kind === 'steps'
    ? {
        ...item,
        steps: item.steps.map(step => enrichMobileThreadStep(step, {
          active: opts.active,
          context: opts.contextByCallId?.get(step.id),
        })),
      }
    : item)
}
