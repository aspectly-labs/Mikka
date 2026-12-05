import assert from 'node:assert/strict'
import test from 'node:test'
import { emptySessionView, foldEvents, type ReceivedEvent } from 'eve/events'
import { projectEveTurn } from './projection'

const turnId = 'turn_fixture'
const started = { type: 'turn.started', data: { turnId, cause: { deliveryId: 'delivery_fixture' }, follows: null } }
const cases = [
  {
    name: 'a failed turn without an error retains the product failure code',
    events: [{ type: 'turn.settled', data: { turnId, outcome: 'failed' } }],
    expected: 'turn_failed',
  },
  {
    name: 'a failed turn with a null error retains the product failure code',
    events: [{ type: 'turn.settled', data: { turnId, outcome: 'failed', error: null } }],
    expected: 'turn_failed',
  },
  {
    name: 'an explicitly committed failure code preserves its safe reference',
    events: [{ type: 'turn.settled', data: {
      turnId, outcome: 'failed', error: { code: 'TURN_FAILED', id: 'fixture-ref', message: 'private diagnostic' },
    } }],
    expected: 'TURN_FAILED · ref fixture-ref',
  },
  {
    name: 'a session-ending provider failure remains visible after Eve cancels its turn',
    events: [
      { type: 'turn.settled', data: { turnId, outcome: 'cancelled' } },
      { type: 'session.ended', data: {
        outcome: 'failed', cause: { turnId }, error: { code: 'MODEL_CALL_FAILED', message: 'private diagnostic' },
      } },
    ],
    expected: 'MODEL_CALL_FAILED',
  },
]

for (const { name, events, expected } of cases) {
  test(name, () => {
    const view = foldEvents(emptySessionView(), [started, ...events].map((event, line) => ({
      ...event,
      meta: { position: { line, index: 0 }, at: '2026-11-11T00:00:00.000Z', endOfLine: true },
    })) as ReceivedEvent[])
    const [reply] = projectEveTurn(view, 'wrun_fixture', turnId, 'failed')
    assert.equal(reply.mikkaFailure, expected)
    assert.doesNotMatch(JSON.stringify(reply), /private diagnostic/)
  })
}
