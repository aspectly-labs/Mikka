import type { ApprovalActionName } from '../../lib/composio-actions'
import type { WriteActionName } from '../../lib/operations/write-schema'

export const appWriteExamples = {
  send_email: { app: 'gmail', input: { to: ['user@example.invalid'], subject: 'Update', body: 'Hello' } },
  create_calendar_event: { app: 'googlecalendar', input: { summary: 'Review', start: '2026-11-24T10:00:00Z', end: '2026-11-24T11:00:00Z' } },
  update_calendar_event: { app: 'googlecalendar', input: { event_id: 'event', summary: 'Review' } },
  cancel_calendar_event: { app: 'googlecalendar', input: { event_id: 'event', send_updates: 'none' } },
  send_slack_message: { app: 'slack', input: { channel: 'C12345678', text: 'Hello' } },
  append_notion_paragraph: { app: 'notion', input: { page_id: '40100000-0000-4000-8000-000000000002', text: 'Hello' } },
} satisfies Record<ApprovalActionName | WriteActionName, { app: string; input: Record<string, unknown> }>
