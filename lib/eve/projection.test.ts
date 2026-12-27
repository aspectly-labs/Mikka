import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptySessionView, foldEvents, type ReceivedEvent } from 'eve/events'
import { projectEveTurn } from './projection'

const turnId = 'turn_0'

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
