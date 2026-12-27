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
