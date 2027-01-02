import assert from 'node:assert/strict'
import test from 'node:test'
import { bestEffortCleanup, drainResponseBody, drainStream } from './cleanup'

test('bestEffortCleanup runs sync and async cleanup without warning on success', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  let count = 0
  await bestEffortCleanup('sync.ok', () => { count += 1 })
  await bestEffortCleanup('async.ok', async () => { count += 1 })
  assert.equal(count, 2)
  assert.equal(warn.mock.callCount(), 0)
})

test('bestEffortCleanup logs structured secret-free warning on sync throw or async rejection', async t => {
  const calls: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { calls.push(args) })

  const secretError = Object.assign(new TypeError('bearer=SUPER_SECRET_TOKEN'), { code: 'ECONNRESET' })
  await bestEffortCleanup('teardown.async', async () => { throw secretError }, { runId: 'run-1' })

  await bestEffortCleanup('teardown.sync', () => {
    throw Object.assign(new Error('sensitive payload'), { name: 'Bad Name With Spaces', code: 'bad code!' })
  })

  await bestEffortCleanup('teardown.nonError', () => { throw 'raw secret string' })

  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0], ['[cleanup] teardown.async failed', {
    runId: 'run-1',
    errorName: 'TypeError',
    errorCode: 'ECONNRESET',
  }])
  assert.deepEqual(calls[1], ['[cleanup] teardown.sync failed', {
    errorName: 'Error',
  }])
  assert.deepEqual(calls[2], ['[cleanup] teardown.nonError failed', {
    errorName: 'UnknownError',
  }])
  assert.doesNotMatch(JSON.stringify(calls), /SUPER_SECRET_TOKEN|sensitive payload|raw secret string/)
})

test('drainStream drains chunks, ignores nullish streams, and warns on stream failure', async t => {
  const calls: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { calls.push(args) })

  await drainStream(null, 'null.stream')
  await drainStream(undefined, 'undefined.stream')

  let pulls = 0
  const okStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      if (pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]))
      else controller.close()
    },
  })
  await drainStream(okStream, 'ok.stream')
  assert.equal(pulls, 2)
  assert.equal(calls.length, 0)

  const failingStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new RangeError('stream aborted'))
    },
  })
  await drainStream(failingStream, 'failing.stream', { scope: 'worker' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['[cleanup] failing.stream failed', {
    scope: 'worker',
    errorName: 'RangeError',
  }])
})

test('drainResponseBody cancels active body cleanly and warns if cancel rejects', async t => {
  const calls: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { calls.push(args) })

  await drainResponseBody({ body: null }, 'empty.response')

  let cancelled = false
  const okResponse = new Response(new ReadableStream({
    cancel() { cancelled = true },
  }))
  await drainResponseBody(okResponse, 'ok.response')
  assert.equal(cancelled, true)
  assert.equal(calls.length, 0)

  const failingBody = {
    cancel: async () => { throw new Error('already locked') },
  } as unknown as ReadableStream<Uint8Array<ArrayBuffer>>
  await drainResponseBody({ body: failingBody }, 'locked.response', { op: 'resize' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['[cleanup] locked.response failed', {
    op: 'resize',
    errorName: 'Error',
  }])
})
