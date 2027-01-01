export type ThreadDeliveryMode = 'queue' | 'steer'
type ThreadDeliveryIntent = ThreadDeliveryMode | 'afterRun'
export type ThreadDeliveryView = {
  modes: ThreadDeliveryMode[]
  queued: { id: string; text: string; status: 'queued' | 'delivering' | 'sent' | 'cancelled' | 'failed'; failureCode: string | null; requestId: string; canSendNow?: boolean; moveUpToken?: string | null; moveDownToken?: string | null }[]
}

/**
 * Compaction cannot execute as an active-turn Codex steer; when a caller
 * submits `/compact` while the composer is in `steer` mode, queue it for
 * post-turn delivery instead of rejecting with `threadDeliveryUnavailable`.
 */
export function normalizeThreadDelivery(
  delivery: ThreadDeliveryIntent | undefined,
  control?: { kind?: string } | null,
): ThreadDeliveryIntent | undefined {
  return delivery === 'steer' && control?.kind === 'compact' ? 'queue' : delivery
}
