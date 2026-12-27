import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildSeatSyncIdempotencyKey,
  drainSeatSyncBatch,
  isSeatSyncConverged,
  SEAT_SYNC_OUTBOX_BATCH_LIMIT,
} from './seat-sync-recovery'
import type { SeatSyncResult } from './seat-sync'

test('isSeatSyncConverged distinguishes terminal convergence from retryable failures', () => {
  assert.equal(isSeatSyncConverged({ synced: true, previousSeats: 2, seats: 1, prorationBehavior: 'create_prorations' }), true)
  for (const reason of ['unchanged', 'not_per_seat', 'inactive_subscription', 'not_resource_subscription', 'unconfigured_price', 'invalid_subscription'] as const) {
    assert.equal(isSeatSyncConverged({ synced: false, reason }), true, `${reason} should converge`)
  }
  for (const reason of ['unconfigured', 'busy', 'revision_conflict', 'concurrent_change'] as const) {
    assert.equal(isSeatSyncConverged({ synced: false, reason }), false, `${reason} must stay pending`)
  }
})

test('buildSeatSyncIdempotencyKey is deterministic across retries and bounded for Stripe', () => {
  const input = {
    anchorId: '00000000-0000-4000-8000-000000000001',
    subscriptionId: 'sub_1234567890abcdef',
    billingRevision: 4,
    currentSeats: 2,
    desiredSeats: 1,
    prorationBehavior: 'create_prorations' as const,
  }
  const keyA = buildSeatSyncIdempotencyKey(input)
  const keyB = buildSeatSyncIdempotencyKey({ ...input })
  assert.equal(keyA, keyB)
  assert.ok(keyA.length <= 255)
  assert.notEqual(keyA, buildSeatSyncIdempotencyKey({ ...input, billingRevision: 5 }))
  assert.notEqual(keyA, buildSeatSyncIdempotencyKey({ ...input, desiredSeats: 3, prorationBehavior: 'always_invoice' }))
})

test('drainSeatSyncBatch retains pending rows on Stripe 503 and converges idempotently without swallowing concurrent rows', async () => {
  const pending = new Set<string>(['row-1', 'row-2'])
  const attempted: string[][] = []
  const acked: string[][] = []
  const anchors: (string | undefined)[] = []
  let armed = 0
  let failStripe = true

  const runDrain = () => drainSeatSyncBatch({
    withLock: async work => ({ acquired: true, value: await work() }),
    readPendingBatchIds: async limit => [...pending].slice(0, limit),
    markAttempted: async ids => { attempted.push([...ids]) },
    runSync: async anchor => {
      anchors.push(anchor)
      if (failStripe) throw new Error('stripe_503')
      // Simulate a new membership change committing while Stripe I/O is in flight.
      if (pending.has('row-1')) pending.add('row-3')
      return { synced: true, previousSeats: 2, seats: 1, prorationBehavior: 'create_prorations' }
    },
    ackBatch: async ids => {
      acked.push([...ids])
      for (const id of ids) pending.delete(id)
    },
    armDueTimer: () => { armed += 1 },
  })

  await assert.rejects(runDrain, /stripe_503/)
  assert.deepEqual(attempted, [['row-1', 'row-2']])
  assert.deepEqual(acked, [])
  assert.deepEqual([...pending], ['row-1', 'row-2'])

  failStripe = false
  const recovered = await runDrain()
  assert.deepEqual(recovered, { synced: true, previousSeats: 2, seats: 1, prorationBehavior: 'create_prorations' })
  // Retry reused the exact same oldest pending row anchor for deterministic idempotency.
  assert.deepEqual(anchors, ['row-1', 'row-1'])
  // Batch ACK covered only the snapshot rows; concurrent row-3 stays pending!
  assert.deepEqual(acked, [['row-1', 'row-2']])
  assert.deepEqual([...pending], ['row-3'])
  assert.equal(armed, 0)
})

test('drainSeatSyncBatch does not ACK on lock contention, revision_conflict, or concurrent_change and re-arms due timer', async () => {
  for (const scenario of [
    { acquired: false as const, expected: 'busy' as const },
    { acquired: true as const, result: { synced: false, reason: 'revision_conflict' } as SeatSyncResult, expected: 'revision_conflict' as const },
    { acquired: true as const, result: { synced: false, reason: 'concurrent_change' } as SeatSyncResult, expected: 'concurrent_change' as const },
  ]) {
    let ackCalls = 0
    let runCalls = 0
    let armed = 0
    const result = await drainSeatSyncBatch({
      withLock: async work => (scenario.acquired ? { acquired: true, value: await work() } : { acquired: false }),
      readPendingBatchIds: async () => ['row-1'],
      markAttempted: async () => {},
      runSync: async () => {
        runCalls += 1
        return scenario.acquired ? scenario.result : { synced: false, reason: 'busy' }
      },
      ackBatch: async () => { ackCalls += 1 },
      armDueTimer: () => { armed += 1 },
    })
    assert.equal(result.synced, false)
    assert.equal(result.reason, scenario.expected)
    assert.equal(ackCalls, 0)
    assert.equal(armed, 1)
    assert.equal(runCalls, scenario.acquired ? 1 : 0)
  }
})

test('drainSeatSyncBatch re-arms due timer when a full batch limit is drained', async () => {
  const fullBatch = Array.from({ length: SEAT_SYNC_OUTBOX_BATCH_LIMIT }, (_, i) => `row-${i}`)
  let armed = 0
  let ackedCount = 0
  const result = await drainSeatSyncBatch({
    withLock: async work => ({ acquired: true, value: await work() }),
    readPendingBatchIds: async limit => fullBatch.slice(0, limit),
    markAttempted: async () => {},
    runSync: async () => ({ synced: false, reason: 'unchanged', seats: 2 }),
    ackBatch: async ids => { ackedCount = ids.length },
    armDueTimer: () => { armed += 1 },
  })
  assert.deepEqual(result, { synced: false, reason: 'unchanged', seats: 2 })
  assert.equal(ackedCount, SEAT_SYNC_OUTBOX_BATCH_LIMIT)
  assert.equal(armed, 1)
})
