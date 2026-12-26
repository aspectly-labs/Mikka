import type { ChatTool } from '@/lib/coordinator/context'

type ToolAction =
  | 'dispatch' | 'dispatchFactory' | 'wake' | 'messageThread' | 'stopThread' | 'createIssue' | 'updateIssue' | 'sendMail' | 'sendSlack' | 'writeNotion'
  | 'writeCalendar' | 'remember' | 'forget' | 'schedule' | 'factory' | 'github'
  | 'viewIssues' | 'viewThreads' | 'searchWeb' | 'readWeb' | 'readMail' | 'readSlack' | 'readNotion' | 'viewCalendar'
  | 'viewDrive' | 'viewFactory' | 'findRepository' | 'other'

const EXACT: Record<string, ToolAction> = {
  dispatch_run: 'dispatch', dispatch_bot_computer: 'dispatch', dispatch_factory_run: 'dispatch', dispatch_factory_task: 'dispatchFactory', wake_bot_computer: 'wake',
  send_to_run: 'messageThread', stop_run: 'stopThread', stop_factory_task: 'stopThread',
  create_issue: 'createIssue', create_issue_from_request: 'createIssue', intake_factory_request: 'createIssue', update_issue: 'updateIssue',
  send_email: 'sendMail', mailbox_send: 'sendMail', send_slack_message: 'sendSlack', append_notion_paragraph: 'writeNotion',
  create_calendar_event: 'writeCalendar', update_calendar_event: 'writeCalendar', cancel_calendar_event: 'writeCalendar',
  remember: 'remember', forget: 'forget',
  list_issues: 'viewIssues', get_issue: 'viewIssues', list_runs: 'viewThreads', get_run: 'viewThreads',
  web_search: 'searchWeb', read_webpage: 'readWeb', start_web_subagent: 'readWeb',
  search_gmail: 'readMail', read_gmail_message: 'readMail', mailbox_inbox: 'readMail', mailbox_sent: 'readMail',
  search_slack_messages: 'readSlack', read_slack_thread: 'readSlack', search_notion_pages: 'readNotion', read_notion_page_blocks: 'readNotion',
  list_calendar_events: 'viewCalendar', get_calendar_event: 'viewCalendar', list_drive_files: 'viewDrive',
  find_repository: 'findRepository', github_tools: 'github', github_call: 'github',
}

export function toolAction(name: string): ToolAction {
  if (EXACT[name]) return EXACT[name]
  if (name.startsWith('schedule_')) return name === 'schedule_list' || name === 'schedule_history' ? 'other' : 'schedule'
  if (/factory/.test(name)) return /^(get|list)_/.test(name) ? 'viewFactory' : 'factory'
  return 'other'
}

/** A preview's string field, whole JSON or cut at 200 characters: the first `"key": "value"` found. */
function field(text: string | undefined, keys: readonly string[]): string | null {
  if (!text) return null
  for (const key of keys) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)`).exec(text)
    if (match?.[1]) {
      try { return JSON.parse(`"${match[1].replace(/\\$/, '')}"`) as string } catch { return match[1] }
    }
  }
  return null
}

/**
 * Whether a call failed, and why. A tool that throws is stored as `error`; a tool that answers `{"error": …}` or
 * `{"ok": false}` is stored as done (lib/coordinator/context.ts), but it failed all the same. `reason` is the error
 * code or message when the output names one.
 */
export function toolFailure(tool: Pick<ChatTool, 'state' | 'output'>): { failed: boolean; reason: string | null } {
  const output = tool.output?.trim() ?? ''
  let top: Record<string, unknown> | null = null
  if (output.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(output)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) top = parsed as Record<string, unknown>
    } catch {
      // boundary-fallback: stored tool output preview may be truncated at 200 chars; fall back to leading-field regex
    }
  }
  // Only the answer's own fields count: an `error` or `ok: false` nested in a listed item is that item's, not the call's.
  const own = (key: string) => top ? (typeof top[key] === 'string' && top[key] ? top[key] as string : null) : field(output.match(new RegExp(`^\\{\\s*"${key}"\\s*:\\s*"[^"]*`))?.[0], [key])
  const reason = own('error') ?? own('code') ?? own('reason') ?? own('message')
  if (tool.state === 'error') return { failed: true, reason: reason ?? (output && !output.startsWith('{') ? output.slice(0, 80) : null) }
  // An empty error (`"error": ""`, null or false) is no error. A preview cut at 200 characters is read only at its start:
  // a cut answer whose `error` or `ok: false` is not its first field is not recognised (known limit; the stored step's
  // own `error` state from spec §6 will cover it).
  const failed = top ? (top.error !== undefined && top.error !== null && top.error !== false && top.error !== '') || top.ok === false
    : /^\{\s*"error"\s*:(?!\s*(?:""|null\b|false\b))/.test(output) || /^\{\s*"ok"\s*:\s*false/.test(output)
  return failed ? { failed: true, reason } : { failed: false, reason: null }
}
