import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelMessage } from 'ai'
import { emptySessionView, foldEvents, type ReceivedEvent } from 'eve/events'
import { projectEveTurn } from './projection'

const turnId = 'turn_0'

test('the saved assistant never receives a route, credential or placeholder as a model label', () => {
  const view = foldEvents(emptySessionView(), [{
    type: 'content.completed', scope: { turnId }, data: { partId: 'p', kind: 'text', phase: 'reply', value: 'Answer.' },
    meta: { position: { line: 0, index: 0 }, at: '2026-11-11T00:00:00Z', endOfLine: true },
  }])
  const project = (model: string | null) => projectEveTurn(view, 's', turnId, 'completed', { model })[0]
  assert.deepEqual(project('lab/model:8b'), {
    role: 'assistant', content: [{ type: 'text', text: 'Answer.' }], mikkaStreamId: 'eve:s:turn_0', mikkaModel: 'lab/model:8b',
  })
  for (const model of [null, 'unknown', 'default', 'auto', 'device:local:model', 'credits:lab/model', 'subscription:plan:model',
    '00000000-0000-4000-8000-000000000001', 'name@example.invalid', 'private key', 'sk-fixture', 'https://example.invalid',
    'C:/models/private', 'models/private.gguf', '/home/alex/model', 'a'.repeat(129)]) {
    assert.ok(!('mikkaModel' in project(model)))
  }
})

function failureFor(...facts: Array<Pick<ReceivedEvent, 'type' | 'data'>>) {
  const events = [
    { type: 'turn.started', data: { turnId, cause: { deliveryId: 'delivery_0' }, follows: null } },
    ...facts,
  ].map((fact, line) => ({ ...fact, meta: { position: { line, index: 0 }, at: '2026-11-11T00:00:00Z', endOfLine: true } })) as ReceivedEvent[]
  const view = foldEvents(emptySessionView(), events)
  const [message] = projectEveTurn(view, 'wrun_fixture', turnId, 'failed')
  return 'mikkaFailure' in message ? message.mikkaFailure : undefined
}

test('a failed Eve turn keeps the product fallback when the turn has no error', () => {
  assert.equal(failureFor({ type: 'turn.settled', data: { turnId, outcome: 'failed' } }), 'turn_failed')
})

test('a provider failure ending the Eve session supplies the cancelled turn’s error', () => {
  assert.equal(failureFor(
    { type: 'turn.settled', data: { turnId, outcome: 'cancelled' } },
    { type: 'session.ended', data: { outcome: 'failed', cause: { turnId }, error: { code: 'MODEL_CALL_FAILED', message: 'Fixture provider failed' } } },
  ), 'MODEL_CALL_FAILED')
})

test('saved chat keeps tool boundaries across Eve commits with identical timestamps, including UTF-16 and hidden citations', async () => {
  const { chatItems } = await import('../coordinator/context')
  const { default: hook } = await import('@mikka/eve/agent/hooks/product')
  const { turnRequest } = await import('./runtime')
  const { ContextContainer, contextStorage } = await import(new URL('./context/container.js', import.meta.resolve('eve')).href)
  const facts = [
    { type: 'content.completed', data: { partId: 'a', kind: 'text', phase: 'narration', value: ' 查🔍 [[artifact:11111111-1111-4111-8111-111111111111]]' } },
    { type: 'call.requested', data: { callId: 'a', owner: { turnId }, capability: { kind: 'tool', name: 'web_search' }, input: {} } },
    { type: 'call.started', data: { callId: 'a' } },
    { type: 'call.settled', data: { callId: 'a', outcome: 'completed', output: null } },
    { type: 'content.completed', data: { partId: 'b', kind: 'text', phase: 'reply', value: 'Done.' } },
  ].map((fact, index) => ({ ...fact, scope: { turnId }, meta: {
    position: { line: Math.max(0, index - 1), index: index === 1 ? 1 : 0 }, at: '2026-11-11T00:00:00Z', endOfLine: index !== 0,
  } }))
  const view = foldEvents(emptySessionView(), facts)
  await contextStorage.run(new ContextContainer(), async () => {
    turnRequest.update(() => ({ scheduledRead: null, displayOrder: [] }))
    for (const event of facts) {
      if (event.type === 'call.requested' || event.type === 'content.completed')
        await hook.events[event.type]!(event as never, { view, position: event.meta.position } as never)
    }
    const messages = projectEveTurn(view, 's', turnId, 'completed', { displayOrder: turnRequest.get().displayOrder })
    assert.deepEqual(messages[1]?.content, [
      { type: 'tool-result', toolCallId: 'a', toolName: 'web_search', output: { type: 'json', value: null } },
    ])
    const [reply] = chatItems(messages.map((message, position) => ({
      message: message as unknown as ModelMessage, position, createdAt: new Date(0),
    })))
    assert.equal(reply.text, '查🔍\n\nDone.')
    assert.deepEqual(reply.activity?.tools.map(({ call, at, state }) => [call, at, state]), [['a', 3, 'done']])
  })
})
