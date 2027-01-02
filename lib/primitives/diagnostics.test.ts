import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { test } from 'node:test'
import {
  publishDiagnosticError,
  runDiagnosticSafely,
} from './diagnostics'

const DIAGNOSTICS_ERROR_CHANNEL = 'mikka:diagnostics:error'

test('publishDiagnosticError emits bounded secret-free metadata to diagnostics_channel', t => {
  const events: unknown[] = []
  const listener = (message: unknown) => {
    events.push(message)
  }
  channel(DIAGNOSTICS_ERROR_CHANNEL).subscribe(listener)
  t.after(() => {
    channel(DIAGNOSTICS_ERROR_CHANNEL).unsubscribe(listener)
  })

  const hostile = new TypeError('secret-token-value-must-never-appear')
  Object.defineProperty(hostile, 'name', {
    get() {
      throw new Error('hostile-name-getter')
    },
  })
  publishDiagnosticError('test.source', hostile, { stage: 'emit' })

  assert.deepEqual(events, [
    { source: 'test.source', stage: 'emit', errorName: 'Error' },
  ])
})

test('runDiagnosticSafely returns value on success and fallback with diagnostic event on failure', t => {
  const events: unknown[] = []
  const listener = (message: unknown) => {
    events.push(message)
  }
  channel(DIAGNOSTICS_ERROR_CHANNEL).subscribe(listener)
  t.after(() => {
    channel(DIAGNOSTICS_ERROR_CHANNEL).unsubscribe(listener)
  })

  assert.equal(runDiagnosticSafely('test.ok', () => 42, 0), 42)
  assert.equal(events.length, 0)

  const fallback = runDiagnosticSafely(
    'test.fail',
    () => {
      throw Object.assign(new RangeError('raw-details'), { code: 'ERR_TEST' })
    },
    null,
    { op: 'clock' },
  )
  assert.equal(fallback, null)
  assert.deepEqual(events, [
    { source: 'test.fail', op: 'clock', errorName: 'RangeError', errorCode: 'ERR_TEST' },
  ])
})
