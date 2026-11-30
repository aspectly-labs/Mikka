import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { EVE_WRITE_RECEIPT_CAPABILITIES, recoverEveApprovedWrite } from './approval-recovery'
import type { ApprovalCall, ApprovalRecord } from './approval-bridge'


test('the seven outer write receipt capabilities are explicit', () => {
  assert.deepEqual(EVE_WRITE_RECEIPT_CAPABILITIES, {
    call_app_tool: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
    send_email: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
    create_calendar_event: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
    update_calendar_event: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
    append_notion_paragraph: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
    send_slack_message: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
    cancel_calendar_event: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
  })
})

test('an ambiguous deterministic intent resolves nothing and never reads or invokes', async () => {
  const call: ApprovalCall = { ownerId: 'owner', botId: randomUUID(), workspaceId: randomUUID(), surface: 'web', sessionId: 'session', turnId: 'turn', callId: 'call', executionId: randomUUID(), name: 'send_slack_message', input: { channel: 'C1', text: 'hello' } }
  const record: ApprovalRecord = { callDigest: 'call', planDigest: 'plan', decision: 'allow', status: 'executing' }
  let reads = 0
  const row = { id: randomUUID(), action: call.name, input: call.input, operationBinding: {}, context: null }
  const result = await recoverEveApprovedWrite(call, record, undefined, {
    pool: { query: async () => ({ rows: [row, { ...row, id: randomUUID() }], rowCount: 2, command: 'SELECT', oid: 0, fields: [] }) } as never,
    operations: () => ({ readback: async () => { reads++; return { status: 'done' } } }),
  })
  assert.equal(result, undefined)
  assert.equal(reads, 0)
})
