import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkContextScopeBoundary,
  classifyContextPayload,
  CONTEXT_STORE_BOUNDARIES,
  CONTEXT_STORE_KINDS,
  contextStoreKindSchema,
  getContextStoreBoundary,
} from './context-scope'

test('context store kinds define exactly memory, drive, and thread_context with immutable boundaries', () => {
  assert.deepEqual([...CONTEXT_STORE_KINDS], ['memory', 'drive', 'thread_context'])
  for (const kind of CONTEXT_STORE_KINDS) {
    assert.equal(contextStoreKindSchema.parse(kind), kind)
    assert.equal(getContextStoreBoundary(kind), CONTEXT_STORE_BOUNDARIES[kind])
  }
  assert.equal(contextStoreKindSchema.safeParse('project_context').success, false)

  assert.equal(CONTEXT_STORE_BOUNDARIES.memory.ownerScope, 'person')
  assert.equal(CONTEXT_STORE_BOUNDARIES.memory.lifespan, 'cross_thread')
  assert.equal(CONTEXT_STORE_BOUNDARIES.memory.mutableByTeammates, false)

  assert.equal(CONTEXT_STORE_BOUNDARIES.drive.ownerScope, 'workspace_or_person')
  assert.equal(CONTEXT_STORE_BOUNDARIES.drive.lifespan, 'persistent_asset')
  assert.equal(CONTEXT_STORE_BOUNDARIES.drive.storesFiles, true)

  assert.equal(CONTEXT_STORE_BOUNDARIES.thread_context.ownerScope, 'thread')
  assert.equal(CONTEXT_STORE_BOUNDARIES.thread_context.lifespan, 'single_thread')
  assert.equal(CONTEXT_STORE_BOUNDARIES.thread_context.crossThreadReadable, false)
})

test('classifyContextPayload routes every payload category to its single canonical store', () => {
  assert.equal(classifyContextPayload('fact'), 'memory')
  assert.equal(classifyContextPayload('preference'), 'memory')
  assert.equal(classifyContextPayload('file'), 'drive')
  assert.equal(classifyContextPayload('artifact'), 'drive')
  assert.equal(classifyContextPayload('turn_message'), 'thread_context')
  assert.equal(classifyContextPayload('thread_instruction'), 'thread_context')
  assert.equal(classifyContextPayload('working_scratch'), 'thread_context')
  assert.throws(() => classifyContextPayload('unknown' as unknown as 'fact'))
})

test('checkContextScopeBoundary fails closed on cross-boundary violations', () => {
  // Memory: cross-thread person-owned facts only; no files, no standing policy, no teammate writes.
  assert.deepEqual(checkContextScopeBoundary('memory', { crossThread: true }), { allowed: true })
  assert.deepEqual(checkContextScopeBoundary('memory', { fileAsset: true }), { allowed: false, reason: 'file_asset_requires_drive' })
  assert.deepEqual(checkContextScopeBoundary('memory', { standingPolicy: true }), { allowed: false, reason: 'standing_policy_not_in_store' })
  assert.deepEqual(checkContextScopeBoundary('memory', { teammateWrite: true }), { allowed: false, reason: 'memory_not_teammate_writable' })

  // Drive: persistent files/assets; never standing policy.
  assert.deepEqual(checkContextScopeBoundary('drive', { fileAsset: true, crossThread: true, teammateWrite: true }), { allowed: true })
  assert.deepEqual(checkContextScopeBoundary('drive', { standingPolicy: true }), { allowed: false, reason: 'standing_policy_not_in_store' })

  // Thread Context: single-thread turns & thread instructions; never cross-thread leakage or persistent file store.
  assert.deepEqual(checkContextScopeBoundary('thread_context', { standingPolicy: true, teammateWrite: true }), { allowed: true })
  assert.deepEqual(checkContextScopeBoundary('thread_context', { crossThread: true }), { allowed: false, reason: 'thread_context_not_cross_thread' })
  assert.deepEqual(checkContextScopeBoundary('thread_context', { fileAsset: true }), { allowed: false, reason: 'file_asset_requires_drive' })
})
