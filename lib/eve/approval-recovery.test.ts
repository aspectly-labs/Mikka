import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { EVE_WRITE_RECEIPT_CAPABILITIES, recoverEveApprovedWrite } from './approval-recovery'
import type { ApprovalCall, ApprovalRecord } from './approval-bridge'
import { writeBindingSchema } from '../operations/write-binding'
import { snapshotDigest as digest } from '../operations/write-target'
import { OperationError } from '../operations/write-error'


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

test('the caller signal reaches the personal write runtime operation context', async () => {
  const runId = randomUUID(), botId = randomUUID(), workspaceId = randomUUID(), actionId = randomUUID()
  const input = { channel: 'C12345678', text: 'hello' }, context = { target: 'channel' }
  const call: ApprovalCall = { ownerId: 'owner', botId, workspaceId, surface: 'web', sessionId: 'session', turnId: 'turn', callId: 'call', executionId: runId, name: 'send_slack_message', input }
  const binding = writeBindingSchema.parse({ provider: 'fixture', accountId: 'account', version: 'v1', payloadDigest: digest(input), contextDigest: digest(context),
    run: { runId, botId, workspaceId, policyVersion: 'direct', decision: 'allow' } })
  const native = { ownerId: call.ownerId, botId, action: call.name, input, accountId: binding.accountId, version: binding.version, context, policy: binding }
  const record: ApprovalRecord = { callDigest: 'call', planDigest: digest(['allow', native]), decision: 'allow', status: 'done', output: { actionId } }
  const row = { id: actionId, action: call.name, input, operationBinding: binding, context }
  const controller = new AbortController()
  let received: AbortSignal | undefined
  const result = await recoverEveApprovedWrite(call, record, controller.signal, {
    pool: { query: async () => ({ rows: [row], rowCount: 1, command: 'SELECT', oid: 0, fields: [] }) } as never,
    operations: (_action, operationContext) => {
      received = operationContext?.signal
      return { readback: async () => ({ status: 'done', error: null, outcome: { id: 'provider-object' } }) }
    },
  })
  assert.equal(received, controller.signal)
  assert.equal(result?.kind, 'converged')
})

test('E2 canonical intent ambiguity keeps the cached write unknown', async () => {
  const runId = randomUUID(), botId = randomUUID(), workspaceId = randomUUID(), actionId = randomUUID()
  const input = { channel: 'C12345678', text: 'hello' }, context = { target: 'channel' }
  const call: ApprovalCall = { ownerId: 'owner', botId, workspaceId, surface: 'web', sessionId: 'session', turnId: 'turn', callId: 'call', executionId: runId, name: 'send_slack_message', input }
  const binding = writeBindingSchema.parse({ provider: 'fixture', accountId: 'account', version: 'v1', payloadDigest: digest(input), contextDigest: digest(context),
    run: { runId, botId, workspaceId, policyVersion: 'direct', decision: 'allow' } })
  const native = { ownerId: call.ownerId, botId, action: call.name, input, accountId: binding.accountId, version: binding.version, context, policy: binding }
  const record: ApprovalRecord = { callDigest: 'call', planDigest: digest(['allow', native]), decision: 'allow', status: 'done', output: { status: 'running', error: 'operationUncertain', actionId } }
  const row = { id: actionId, action: call.name, input, operationBinding: binding, context }
  let providerReads = 0
  const result = await recoverEveApprovedWrite(call, record, undefined, {
    pool: { query: async () => ({ rows: [row], rowCount: 1, command: 'SELECT', oid: 0, fields: [] }) } as never,
    operations: () => ({ readback: async () => { providerReads++; throw new OperationError('operationIntentAmbiguous') } }),
  })
  assert.deepEqual(result, { kind: 'uncertain', output: { status: 'running', error: 'operationUncertain', actionId } })
  assert.equal(providerReads, 1, 'the ambiguity is raised by the owned readback before any provider lookup')
})

test('non-ambiguous readback errors keep their original cause', async () => {
  const runId = randomUUID(), botId = randomUUID(), workspaceId = randomUUID(), actionId = randomUUID()
  const input = { channel: 'C12345678', text: 'hello' }, context = { target: 'channel' }
  const call: ApprovalCall = { ownerId: 'owner', botId, workspaceId, surface: 'web', sessionId: 'session', turnId: 'turn', callId: 'call', executionId: runId, name: 'send_slack_message', input }
  const binding = writeBindingSchema.parse({ provider: 'fixture', accountId: 'account', version: 'v1', payloadDigest: digest(input), contextDigest: digest(context),
    run: { runId, botId, workspaceId, policyVersion: 'direct', decision: 'allow' } })
  const native = { ownerId: call.ownerId, botId, action: call.name, input, accountId: binding.accountId, version: binding.version, context, policy: binding }
  const record: ApprovalRecord = { callDigest: 'call', planDigest: digest(['allow', native]), decision: 'allow', status: 'done', output: { status: 'running', error: 'operationUncertain', actionId } }
  const row = { id: actionId, action: call.name, input, operationBinding: binding, context }
  await assert.rejects(
    recoverEveApprovedWrite(call, record, undefined, {
      pool: { query: async () => ({ rows: [row], rowCount: 1, command: 'SELECT', oid: 0, fields: [] }) } as never,
      operations: () => ({ readback: async () => { throw new OperationError('writePolicyUnavailable') } }),
    }),
    error => error instanceof OperationError && error.message === 'writePolicyUnavailable',
  )
})
