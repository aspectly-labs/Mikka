import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptySessionView, foldEvents, type ReceivedEvent } from 'eve/events'
import { projectEveTurn } from './projection'

const turnId = 'turn_0'

test('the saved assistant never receives a route, credential or placeholder as a model label', () => {
  const view = foldEvents(emptySessionView(), [{
    type: 'content.completed', scope: { turnId }, data: { partId: 'p', kind: 'text', phase: 'reply', value: 'Answer.' },
    meta: { position: { line: 0, index: 0 }, at: '2026-11-11T00:00:00Z', endOfLine: true },
  }])
  const project = (model: string | null) => projectEveTurn(view, 's', turnId, 'completed', undefined, model)[0]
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
