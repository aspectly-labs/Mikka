import { toolAction } from '@/lib/coordinator/tool-activity'
import { DYNAMIC_TOOL_NAMES } from '@/lib/coordinator/tool-metadata'
import type { ThreadStep } from '@/lib/issue-run-conversation'
import { classifyShellCommand, type CodexCommandAction } from './mobile-tool-shell'
import {
  EDIT_NAMES,
  extractFileChanges,
  MAX_DETAIL_CHARS,
  nonEmptyString,
  recordOf,
  type CodexFileChange,
} from './mobile-tool-values'

export type CodexToolKind =
  | 'read'
  | 'search'
  | 'listFiles'
  | 'exec'
  | 'edit'
  | 'mcp'
  | 'web'
  | 'agent'
  | 'think'
  | 'other'

export type CodexAgentAction = 'spawn' | 'message' | 'wait' | 'stop' | 'other'

export type ToolClassification = {
  codexKind: CodexToolKind
  command?: string
  cwd?: string
  commandActions?: CodexCommandAction[]
  path?: string
  query?: string
  url?: string
  fileChanges?: CodexFileChange[]
  server?: string
  mcpTool?: string
  agentAction?: CodexAgentAction
  targetThreadId?: string
}

const READ_NAMES = new Set(['read', 'read_file', 'view', 'view_file', 'notebookread', 'cat', 'image_view', 'view_image'])
const LIST_NAMES = new Set(['ls', 'list_dir', 'list_files', 'find_by_name', 'glob', 'directory_tree'])
const SEARCH_NAMES = new Set([
  'grep', 'grep_search', 'search', 'find', 'file_search', 'codebase_search',
  'find_repository', 'list_issues', 'get_issue', 'list_runs', 'get_run',
  'search_gmail', 'read_gmail_message', 'mailbox_inbox', 'mailbox_sent',
  'search_slack_messages', 'read_slack_thread', 'search_notion_pages', 'read_notion_page_blocks',
  'list_calendar_events', 'get_calendar_event', 'list_drive_files',
])
export const WEB_NAMES = new Set(['webfetch', 'websearch', 'web_search', 'read_webpage', 'start_web_subagent', 'fetch'])
export const AGENT_NAMES = new Set([
  'task', 'agent', 'spawn_agent', 'send_input', 'resume_agent', 'wait_agent', 'wait',
  'close_agent', 'interrupt_agent', 'send_message', 'followup_task',
  'dispatch_run', 'dispatch_bot_computer', 'dispatch_factory_run', 'dispatch_factory_task',
  'wake_bot_computer', 'send_to_run', 'stop_run', 'stop_factory_task',
])
const THINK_NAMES = new Set(['reasoning', 'think', 'todowrite', 'update_plan', 'plan', 'taskcreate', 'taskupdate'])
const MIKKA_MCP_ACTIONS = new Set([
  'createIssue', 'updateIssue', 'sendMail', 'sendSlack', 'writeNotion', 'writeCalendar',
  'remember', 'forget', 'schedule', 'factory', 'github',
])
const DECLINED_PATTERN = /\b(?:declined|denied|rejected|permission_denied|approval_denied|user_rejected|policy_denied)\b/i

const STEP_KIND_FALLBACK: Partial<Record<ThreadStep['kind'], CodexToolKind>> = {
  delegate: 'agent', todo: 'think', read: 'read', search: 'search', edit: 'edit', web: 'web',
}

function dynamicOperation(name: string, inputFields: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(DYNAMIC_TOOL_NAMES, name)) return undefined
  const field = DYNAMIC_TOOL_NAMES[name as keyof typeof DYNAMIC_TOOL_NAMES].field
  const raw = inputFields[field]
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

export function effectiveArgs(name: string, inputFields: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(DYNAMIC_TOOL_NAMES, name)) return inputFields
  const nested = recordOf(inputFields.arguments)
  return Object.keys(nested).length ? nested : inputFields
}

function parseMcpName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name)
  return match ? { server: match[1], tool: match[2] } : undefined
}

function classifyAgentAction(name: string): CodexAgentAction {
  const lower = name.toLowerCase()
  if (lower.includes('stop') || lower.includes('close') || lower.includes('interrupt')) return 'stop'
  if (lower.includes('wait')) return 'wait'
  if (lower.includes('send') || lower.includes('message') || lower.includes('followup')) return 'message'
  if (lower.includes('dispatch') || lower.includes('spawn') || lower.includes('wake') || lower === 'task' || lower === 'agent') return 'spawn'
  return 'other'
}

function classifyNonShellKind(name: string, inputFields: Record<string, unknown>): CodexToolKind {
  const lower = name.toLowerCase()
  if (parseMcpName(name)) return 'mcp'
  if (name === 'call_personal_mcp_tool' || name === 'call_app_tool' || name === 'github_call' || name === 'github_tools') return 'mcp'
  if (AGENT_NAMES.has(lower)) return 'agent'
  if (THINK_NAMES.has(lower)) return 'think'
  if (EDIT_NAMES.has(lower)) return 'edit'
  if (WEB_NAMES.has(lower)) return 'web'
  if (READ_NAMES.has(lower)) return 'read'
  if (LIST_NAMES.has(lower)) return 'listFiles'
  if (SEARCH_NAMES.has(lower)) return 'search'

  const action = toolAction(name)
  if (action === 'dispatch' || action === 'dispatchFactory' || action === 'wake' || action === 'messageThread' || action === 'stopThread') return 'agent'
  if (action === 'searchWeb' || action === 'readWeb') return 'web'
  if (MIKKA_MCP_ACTIONS.has(action)) return 'mcp'
  if (action === 'viewIssues' || action === 'viewThreads' || action === 'findRepository' || action === 'readMail' || action === 'readSlack' || action === 'readNotion' || action === 'viewCalendar' || action === 'viewDrive' || action === 'viewFactory') {
    return 'search'
  }

  if (dynamicOperation(name, inputFields)?.toLowerCase()) return 'mcp'
  if (/^(?:read|view|open)_/.test(lower)) return 'read'
  if (/^(?:list)_/.test(lower)) return 'listFiles'
  if (/^(?:search|find|grep|get|query)_/.test(lower)) return 'search'
  if (/^(?:edit|write|update|patch|delete|remove|move)_/.test(lower)) return 'edit'
  return 'other'
}

export function isDeclinedError(code?: string, detail?: string, message?: string): boolean {
  return [code, detail, message].some(part => typeof part === 'string' && DECLINED_PATTERN.test(part))
}

function extractMcpIdentity(name: string, inputFields: Record<string, unknown>, args: Record<string, unknown>): { server: string; tool: string } {
  const parsed = parseMcpName(name)
  if (parsed) return parsed
  const op = dynamicOperation(name, inputFields)
  if (name === 'github_call' || name === 'github_tools') return { server: 'github', tool: op ?? name }
  if (name === 'call_personal_mcp_tool') {
    return { server: nonEmptyString(inputFields.server ?? args.server ?? args.serverName, 80) ?? 'mcp', tool: op ?? name }
  }
  if (name === 'call_app_tool') {
    return { server: nonEmptyString(inputFields.toolkit ?? args.toolkit ?? args.app ?? args.connector, 80) ?? 'app', tool: op ?? name }
  }
  return { server: 'mikka', tool: op ?? name }
}

function extractTargetThreadId(args: Record<string, unknown>, outputFields: Record<string, unknown>): string | undefined {
  for (const source of [outputFields, args]) {
    for (const key of ['runId', 'threadId', 'receiverThreadId', 'targetThreadId']) {
      const val = nonEmptyString(source[key], 120)
      if (val) return val
    }
  }
  return undefined
}

export function buildCompactDetail(
  kind: CodexToolKind,
  opts: {
    command?: string; path?: string; query?: string; url?: string; quote?: string; target?: string
    server?: string; tool?: string; fileChange?: CodexFileChange; fallbackDetail?: string | null
  },
): string | undefined {
  if (kind === 'exec' && opts.command) return nonEmptyString(opts.command, MAX_DETAIL_CHARS)
  if (kind === 'edit' && opts.fileChange?.path) return nonEmptyString(opts.fileChange.path, MAX_DETAIL_CHARS)
  if ((kind === 'read' || kind === 'listFiles') && opts.path) return nonEmptyString(opts.path, MAX_DETAIL_CHARS)
  if (kind === 'search' && (opts.query || opts.path)) return nonEmptyString(opts.query ?? opts.path, MAX_DETAIL_CHARS)
  if (kind === 'web' && (opts.query || opts.url)) return nonEmptyString(opts.query ?? opts.url, MAX_DETAIL_CHARS)
  if (opts.quote) return nonEmptyString(opts.quote, MAX_DETAIL_CHARS)
  if (opts.target) return nonEmptyString(opts.target, MAX_DETAIL_CHARS)
  if (opts.fallbackDetail) return nonEmptyString(opts.fallbackDetail, MAX_DETAIL_CHARS)
  if (kind === 'mcp' && opts.server && opts.tool) return nonEmptyString(`${opts.server} · ${opts.tool}`, MAX_DETAIL_CHARS)
  return undefined
}

export function classifyToolSemantics(opts: {
  name: string
  inputFields: Record<string, unknown>
  args: Record<string, unknown>
  rawInputText?: string
  rawOutput?: string
  outputFields: () => Record<string, unknown>
  rawShellCmd?: string
  isShell: boolean
  cwd?: string
  target?: string
  scope?: string
  stepKind?: ThreadStep['kind']
  fileChangeEvents?: readonly CodexFileChange[]
}): ToolClassification {
  let cwd = opts.cwd
  if (opts.rawShellCmd) {
    const classified = classifyShellCommand(opts.rawShellCmd)
    if (!cwd && classified.inferredCwd) cwd = classified.inferredCwd
    return {
      codexKind: classified.kind,
      command: classified.command,
      cwd,
      commandActions: classified.commandActions,
      path: classified.path,
      query: classified.query,
    }
  }
  if (opts.isShell) return { codexKind: 'exec', cwd }

  const rawKind = classifyNonShellKind(opts.name, opts.inputFields)
  const codexKind = rawKind === 'other' && opts.stepKind ? (STEP_KIND_FALLBACK[opts.stepKind] ?? 'other') : rawKind
  const { args, target } = opts
  const isStep = opts.stepKind !== undefined

  if (codexKind === 'read') {
    return { codexKind, cwd, path: nonEmptyString(args.file_path ?? args.path ?? args.notebook_path ?? args.file ?? target, 400, false) }
  }
  if (codexKind === 'listFiles') {
    return { codexKind, cwd, path: nonEmptyString(args.path ?? args.directory ?? args.dir ?? (isStep ? opts.scope : args.pattern) ?? target, 400, false) }
  }
  if (codexKind === 'search') {
    return {
      codexKind,
      cwd,
      query: nonEmptyString(args.pattern ?? args.query ?? args.q ?? (!isStep ? args.search : undefined) ?? target, MAX_DETAIL_CHARS),
      path: nonEmptyString(args.path ?? args.directory ?? (isStep ? opts.scope : args.repository ?? args.repo), 400, false),
    }
  }
  if (codexKind === 'edit') {
    const changes = extractFileChanges(opts.name, args, opts.rawOutput, target, opts.rawInputText, opts.fileChangeEvents)
    return { codexKind, cwd, ...(changes.length ? { fileChanges: changes, path: changes[0].path } : {}) }
  }
  if (codexKind === 'web') {
    const url = nonEmptyString(args.url ?? (isStep && target?.startsWith('http') ? target : undefined), 500, false)
    const query = nonEmptyString(args.query ?? args.q ?? (!isStep ? args.task : undefined) ?? args.prompt ?? (!url ? target : undefined), MAX_DETAIL_CHARS)
    return { codexKind, cwd, url, query }
  }
  if (codexKind === 'mcp') {
    const identity = extractMcpIdentity(opts.name, opts.inputFields, args)
    return { codexKind, cwd, server: identity.server, mcpTool: identity.tool }
  }
  if (codexKind === 'agent') {
    return { codexKind, cwd, agentAction: classifyAgentAction(opts.name), targetThreadId: extractTargetThreadId(args, opts.outputFields()) }
  }
  return { codexKind, cwd }
}
