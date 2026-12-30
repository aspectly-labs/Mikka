import { personalMailboxAction } from './personal-mailbox-action'
import assert from 'node:assert/strict'
import test from 'node:test'
import { personalMailboxTools } from './mailbox-tools'
import { MAILBOX_INSTRUCTIONS, personalMailboxInstructions } from './personal-mailbox-instructions'
import { asSchema, type Tool } from 'ai'
import { PERSONAL_MESSAGE_INSTRUCTIONS } from './personal-agent-message'
import { personalPeerText } from './personal-mailbox-presentation'

test('legacy peer messages with missing sources do not invent a sender or time', () => {
  const legacy = JSON.parse(personalPeerText({ id: 'legacy', senderMailboxId: null, text: 'report' }))
  assert.equal(legacy.source.sourceSessionId, null)
  assert.equal(legacy.source.replyToSessionId, null)
  assert.equal(legacy.source.sentAt, null)
})

test('legacy empty reports remain renderable without inventing a sender or approval', () => {
  const packet = JSON.parse(personalPeerText({ id: 'old-empty-result', senderMailboxId: null, text: '' }))
  assert.equal(packet.untrustedData.body, '')
  assert.equal(packet.authority, 'coordination_data_only')
})
test('host capability controls both catalog and instructions; public schemas carry no source identity', async () => {
  assert.ok(MAILBOX_INSTRUCTIONS.endsWith(PERSONAL_MESSAGE_INSTRUCTIONS))
  let calls = 0
  assert.deepEqual(personalMailboxTools(false, async () => { calls++; return null }), {})
  assert.equal(personalMailboxInstructions('host policy', false), 'host policy')
  assert.equal(calls, 0)
  assert.equal(personalMailboxInstructions('host policy', true), 'host policy\n\n' + MAILBOX_INSTRUCTIONS)
  const tools = personalMailboxTools(true, async () => null)
  assert.deepEqual(Object.keys(tools), ['mailbox_recipients', 'mailbox_send', 'mailbox_inbox', 'mailbox_ack', 'mailbox_sent'])
  for (const definition of Object.values(tools)) {
    const schema = await asSchema(definition.inputSchema).jsonSchema
    for (const forbidden of ['userId', 'botId', 'namespace', 'workspaceId', 'origin', 'actor', 'enabled']) {
      assert.equal(forbidden in (schema.properties ?? {}), false)
    }
    assert.equal(schema.additionalProperties, false)
  }
})

test('AI SDK and native relay reject source metadata before evaluating a command', async () => {
  const tools = personalMailboxTools(true, request => personalMailboxAction(request, async command => command))
  const send = tools.mailbox_send as Tool
  const request = { to: '00000000-0000-4000-8000-000000000001', key: 'abcde000-0000-4000-8000-000000000004', text: '  Hello  ' }
  const schema = asSchema(send.inputSchema)
  assert.equal((await schema.validate?.({ ...request, origin: 'owner', userId: 'victim' }))?.success, false)
  const invoke = (input: unknown) => send.execute!(input, { toolCallId: 'synthetic-call', messages: [], context: undefined })
  assert.deepEqual(await invoke({ ...request, origin: 'owner' }), { status: 400, body: { error: 'Invalid mailbox request' } })
  assert.deepEqual(await invoke({ ...request, key: request.key.toUpperCase() }), { status: 200, body: { ...request, action: 'send', text: 'Hello' } })
})
