import type { SeatSyncResult } from './seat-sync'

export const SEAT_SYNC_OUTBOX_BATCH_LIMIT = 100

/** Returns true only when Stripe and local workspace_billing state have converged (or are a terminal no-op). */
export function isSeatSyncConverged(result: SeatSyncResult): boolean {
  if (result.synced) return true
  return result.reason === 'not_resource_subscription'
    || result.reason === 'inactive_subscription'
    || result.reason === 'unconfigured_price'
    || result.reason === 'not_per_seat'
    || result.reason === 'unchanged'
    || result.reason === 'invalid_subscription'
}

/** Deterministic Stripe Idempotency-Key anchored on the oldest pending outbox row in the batch. */
export function buildSeatSyncIdempotencyKey(input: {
  anchorId: string
  subscriptionId: string
  billingRevision: number
  currentSeats: number
  desiredSeats: number
  prorationBehavior: 'always_invoice' | 'create_prorations'
}): string {
  return `seat-sync:${input.anchorId}:${input.subscriptionId}:${input.billingRevision}:${input.currentSeats}:${input.desiredSeats}:${input.prorationBehavior}`
}

export interface SeatSyncBatchDeps {
  withLock: <T>(work: () => Promise<T>) => Promise<{ acquired: true; value: T } | { acquired: false }>
  readPendingBatchIds: (limit: number) => Promise<string[]>
  markAttempted: (batchIds: readonly string[]) => Promise<void>
  runSync: (idempotencyAnchor: string | undefined) => Promise<SeatSyncResult>
  ackBatch: (batchIds: readonly string[]) => Promise<void>
  armDueTimer: () => void
}

/**
 * Coordinates one cross-process locked seat-sync batch:
 * - Contended lock returns `busy` without touching outbox ACKs and re-arms the due timer.
 * - Stamps `seatSyncAttemptAt` before Stripe I/O so failures back off cleanly.
 * - ACKs `seatSyncedAt` ONLY for the exact `batchIds` read before sync, and ONLY when converged.
 * - Never swallows concurrent rows inserted after the batch snapshot.
 */
export async function drainSeatSyncBatch(deps: SeatSyncBatchDeps): Promise<SeatSyncResult> {
  const locked = await deps.withLock(async () => {
    const batchIds = await deps.readPendingBatchIds(SEAT_SYNC_OUTBOX_BATCH_LIMIT)
    if (batchIds.length) {
      await deps.markAttempted(batchIds)
    }
    const result = await deps.runSync(batchIds[0])
    if (batchIds.length && isSeatSyncConverged(result)) {
      await deps.ackBatch(batchIds)
      if (batchIds.length >= SEAT_SYNC_OUTBOX_BATCH_LIMIT) {
        deps.armDueTimer()
      }
    } else if (batchIds.length && !isSeatSyncConverged(result)) {
      deps.armDueTimer()
    }
    return result
  })
  if (!locked.acquired) {
    deps.armDueTimer()
    return { synced: false, reason: 'busy' }
  }
  return locked.value
}
