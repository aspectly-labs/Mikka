import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertContextScopeBoundary, checkContextScopeBoundary } from './context-scope'

test('checkContextScopeBoundary enforces Memory, Drive, and Thread Context ownership boundaries', () => {
  const memoryOk = checkContextScopeBoundary({
    store: 'memory',
    category: 'user_fact',
    actorId: 'user-1',
    ownerId: 'user-1',
  })
  assert.equal(memoryOk.ok, true)
  if (memoryOk.ok) {
    assert.equal(memoryOk.boundary.ownerModel, 'person')
    assert.equal(memoryOk.boundary.teammateWritable, false)
    assert.equal(memoryOk.boundary.mayCarryStandingPolicy, false)
  }

  const driveOk = checkContextScopeBoundary({
    store: 'drive',
    category: 'plan_document',
    actorId: 'bot-1',
    ownerId: 'ws-1',
  })
  assert.equal(driveOk.ok, true)
  if (driveOk.ok) {
    assert.equal(driveOk.boundary.ownerModel, 'workspace_or_scope')
    assert.equal(driveOk.boundary.crossThread, true)
  }

  const threadOk = checkContextScopeBoundary({
    store: 'thread_context',
    category: 'thread_instruction',
    sourceThreadId: 'thread-1',
    targetThreadId: 'thread-1',
  })
  assert.equal(threadOk.ok, true)
  if (threadOk.ok) {
    assert.equal(threadOk.boundary.crossThread, false)
  }
})

test('checkContextScopeBoundary fails closed on cross-store writes, teammate memory writes, and cross-thread leaks', () => {
  assert.deepEqual(
    checkContextScopeBoundary({
      store: 'memory',
      category: 'plan_document',
      actorId: 'user-1',
      ownerId: 'user-1',
    }),
    { ok: false, reason: 'category_store_mismatch', expectedStore: 'drive' },
  )

  assert.deepEqual(
    checkContextScopeBoundary({
      store: 'drive',
      category: 'user_preference',
      actorId: 'user-1',
      ownerId: 'user-1',
    }),
    { ok: false, reason: 'category_store_mismatch', expectedStore: 'memory' },
  )

  assert.deepEqual(
    checkContextScopeBoundary({
      store: 'memory',
      category: 'user_fact',
      actorId: 'teammate-2',
      ownerId: 'user-1',
    }),
    { ok: false, reason: 'memory_owner_mismatch', expectedStore: 'memory' },
  )

  assert.deepEqual(
    checkContextScopeBoundary({
      store: 'thread_context',
      category: 'working_scratch',
      sourceThreadId: 'thread-1',
      targetThreadId: 'thread-2',
    }),
    { ok: false, reason: 'thread_context_cross_thread', expectedStore: 'thread_context' },
  )

  assert.deepEqual(
    checkContextScopeBoundary({
      store: 'unknown' as never,
      category: 'user_fact',
    }),
    { ok: false, reason: 'unknown_store' },
  )
})

test('assertContextScopeBoundary returns boundary on valid scope and throws ActionFailureError on violation', () => {
  const boundary = assertContextScopeBoundary({
    store: 'drive',
    category: 'persistent_artifact',
  })
  assert.equal(boundary.store, 'drive')

  assert.throws(
    () => assertContextScopeBoundary({
      store: 'memory',
      category: 'user_fact',
      actorId: 'teammate-2',
      ownerId: 'user-1',
    }),
    /validationGeneric/,
  )
})
