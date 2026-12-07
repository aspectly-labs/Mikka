import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ReceivedEvent } from 'eve/events'
import { ActionFailureError, runAction } from '@/lib/action-error'
import { executeEveSessionControl } from './session-control'

function makeEvents(...facts: Array<Pick<ReceivedEvent, 'type' | 'data'>>): ReceivedEvent[] {
  return facts.map((fact, line) => ({
    ...fact,
    meta: { position: { line, index: 0 }, at: '2026-12-06T00:00:00Z', endOfLine: true },
  })) as ReceivedEvent[]
}

const IDLE_EVENTS = makeEvents(
  { type: 'session.started', data: { sessionId: 'sess_1' } },
  { type: 'turn.started', data: { turnId: 'turn_1', cause: { deliveryId: 'del_1' }, follows: null } },
  { type: 'turn.settled', data: { turnId: 'turn_1', outcome: 'completed' } },
)

const BUSY_EVENTS = makeEvents(
  { type: 'session.started', data: { sessionId: 'sess_1' } },
  { type: 'turn.started', data: { turnId: 'turn_1', cause: { deliveryId: 'del_1' }, follows: null } },
)

test('new prewarmed session short-circuits as already compact/clear without calling Eve control routes', async () => {
  let compactCalls = 0
  let clearCalls = 0
  const session = {
    async snapshot() { return { events: [] as ReceivedEvent[] } },
    async compact() { compactCalls++; return { async result() { return { status: 'handled' } } } },
    async clear() { clearCalls++; return { async result() { return { status: 'handled' } } } },
  }
  assert.equal(await executeEveSessionControl(session, 'compact'), true)
  assert.equal(await executeEveSessionControl(session, 'clear'), true)
  assert.equal(compactCalls, 0)
  assert.equal(clearCalls, 0)
})

test('busy session rejects with threadWorking before dispatching compact or clear', async () => {
  let called = false
  const session = {
    async snapshot() { return { events: BUSY_EVENTS } },
    async compact() { called = true; return { async result() { return { status: 'handled' } } } },
    async clear() { called = true; return { async result() { return { status: 'handled' } } } },
  }
  await assert.rejects(
    executeEveSessionControl(session, 'compact'),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'threadWorking',
  )
  await assert.rejects(
    executeEveSessionControl(session, 'clear'),
    (error: unknown) => error instanceof ActionFailureError && error.code === 'threadWorking',
  )
  assert.equal(called, false)
})

test('settled compact and clear succeed on an idle session', async () => {
  const session = {
    async snapshot() { return { events: IDLE_EVENTS } },
    async compact() { return { async result() { return { status: 'handled' } } } },
    async clear() { return { async result() { return { status: 'handled' } } } },
  }
  assert.equal(await executeEveSessionControl(session, 'compact'), true)
  assert.equal(await executeEveSessionControl(session, 'clear'), true)
})

test('failed compact and clear deliveries fail closed with coordinatorUnavailable instead of false success', async () => {
  const upstreamError = { code: 'COMPACTION_FAILED', message: 'Upstream compaction error' }
  const session = {
    async snapshot() { return { events: IDLE_EVENTS } },
    async compact() { return { async result() { return { status: 'failed', error: upstreamError } } } },
    async clear() { return { async result() { return { status: 'failed', error: upstreamError } } } },
  }

  for (const control of ['compact', 'clear'] as const) {
    await assert.rejects(
      executeEveSessionControl(session, control),
      (error: unknown) => error instanceof ActionFailureError
        && error.code === 'coordinatorUnavailable'
        && error.cause === upstreamError,
    )
    const actionResult = await runAction(async () => ({ [control]: await executeEveSessionControl(session, control) }))
    assert.deepEqual(actionResult, { error: 'coordinatorUnavailable', params: undefined })
  }
})

test('transport errors are wrapped in ActionFailureError(coordinatorUnavailable) preserving cause', async () => {
  const transportError = new Error('socket hang up')
  const session = {
    async snapshot() { return { events: IDLE_EVENTS } },
    async compact() { throw transportError },
    async clear() { throw transportError },
  }
  await assert.rejects(
    executeEveSessionControl(session, 'compact'),
    (error: unknown) => error instanceof ActionFailureError
      && error.code === 'coordinatorUnavailable'
      && error.cause === transportError,
  )
})
