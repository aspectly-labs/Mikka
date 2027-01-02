import assert from 'node:assert/strict'
import test from 'node:test'
import { bestEffortCleanup, drainResponseBody, drainStream, joinSettlement, rollbackQuietly, safeErrorSummary } from './cleanup'

test('safeErrorSummary reads own/prototype data properties without invoking throwing getters', () => {
  let nameGetterCalls = 0
  let codeGetterCalls = 0
  class HostileError extends Error {
    get name(): string {
      nameGetterCalls += 1
      throw new Error('SECRET_NAME_GETTER')
    }
    get code(): string {
      codeGetterCalls += 1
      throw new Error('SECRET_CODE_GETTER')
    }
  }

  assert.deepEqual(safeErrorSummary(new HostileError('SECRET_MSG')), { errorName: 'Error' })
  assert.equal(nameGetterCalls, 0)
  assert.equal(codeGetterCalls, 0)

  const ownGetterError = new Error('SECRET_MSG')
  Object.defineProperty(ownGetterError, 'name', {
    get() {
      nameGetterCalls += 1
      throw new Error('OWN_NAME_GETTER')
    },
  })
  Object.defineProperty(ownGetterError, 'code', {
    get() {
      codeGetterCalls += 1
      throw new Error('OWN_CODE_GETTER')
    },
  })
  assert.deepEqual(safeErrorSummary(ownGetterError), { errorName: 'Error' })
  assert.equal(nameGetterCalls, 0)
  assert.equal(codeGetterCalls, 0)

  assert.deepEqual(safeErrorSummary(Object.assign(new TypeError('secret'), { code: 'EPIPE' })), {
    errorName: 'TypeError',
    errorCode: 'EPIPE',
  })
  assert.deepEqual(safeErrorSummary(Object.assign(new Error('secret'), { name: 'invalid name!', code: 'bad code!' })), {
    errorName: 'Error',
  })
  assert.deepEqual(safeErrorSummary({ get name() { throw new Error('plain hostile') } }), {
    errorName: 'UnknownError',
  })
})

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

test('rollbackQuietly issues ROLLBACK and warns without throwing if connection is already closed', async t => {
  const calls: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { calls.push(args) })

  const queries: string[] = []
  await rollbackQuietly({ query: async sql => { queries.push(sql) } }, 'tx.ok')
  assert.deepEqual(queries, ['ROLLBACK'])
  assert.equal(calls.length, 0)

  await rollbackQuietly({
    query: async () => { throw Object.assign(new Error('Connection terminated'), { code: '57P01' }) },
  }, 'tx.dropped', { runId: 'run-9' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['[cleanup] tx.dropped failed', {
    runId: 'run-9',
    errorName: 'Error',
    errorCode: '57P01',
  }])
})

test('joinSettlement awaits settlement and notifies callback on rejection without rejecting', async () => {
  const seen: unknown[] = []
  await joinSettlement(Promise.resolve('ok'), error => { seen.push(error) })
  assert.equal(seen.length, 0)

  const failure = new Error('primary-owned-failure')
  await joinSettlement(Promise.reject(failure), error => { seen.push(error) })
  assert.deepEqual(seen, [failure])
})
