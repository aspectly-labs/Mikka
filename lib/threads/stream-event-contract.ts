import { z } from 'zod'
import { userWorkStatusSchema } from '../user-work-status'

const normalizedUuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * Canonical user-facing live stream event payloads routed strictly by `threadId`
 * and monotonic `seq` (#4072 / ADR 2026-12-06-1325).
 *
 * Internal `runId` / `rootRunId` / `projectId` keys are strictly forbidden in
 * both the envelope and every event payload.
 */
export const threadStreamPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('status_changed'),
    status: userWorkStatusSchema,
  }),
  z.strictObject({
    kind: z.literal('message_delta'),
    messageId: normalizedUuidSchema,
    delta: z.string().min(1).max(32_768),
  }),
  z.strictObject({
    kind: z.literal('message_completed'),
    messageId: normalizedUuidSchema,
  }),
  z.strictObject({
    kind: z.literal('artifact_published'),
    artifactId: normalizedUuidSchema,
    group: z.enum(['plans', 'pullRequests', 'reports', 'captures']),
  }),
  z.strictObject({
    kind: z.literal('machine_state_changed'),
    machineState: z.enum(['running', 'sleeping', 'online', 'offline', 'ended']),
  }),
  z.strictObject({
    kind: z.literal('checkpoint_recorded'),
    checkpointId: normalizedUuidSchema,
  }),
])
export type ThreadStreamPayload = z.infer<typeof threadStreamPayloadSchema>

export const threadStreamEventSchema = z.strictObject({
  version: z.literal(1),
  workspaceId: normalizedUuidSchema,
  threadId: normalizedUuidSchema,
  seq: z.number().int().min(1),
  emittedAt: z.iso.datetime(),
  payload: threadStreamPayloadSchema,
})
export type ThreadStreamEvent = z.infer<typeof threadStreamEventSchema>

/**
 * Canonical live push channel key scoped strictly by `(workspaceId, threadId)`.
 * Never keys a user-facing stream on internal `runId`.
 */
export function threadStreamChannelKey(workspaceId: string, threadId: string): string {
  const ws = normalizedUuidSchema.parse(workspaceId)
  const th = normalizedUuidSchema.parse(threadId)
  return `ws:${ws}:thread:${th}`
}

/**
 * Build and validate a strict Thread-ID-first live stream envelope.
 */
export function createThreadStreamEnvelope(input: {
  workspaceId: string
  threadId: string
  seq: number
  emittedAt?: string | Date
  payload: ThreadStreamPayload
}): ThreadStreamEvent {
  const emittedAt = input.emittedAt instanceof Date
    ? input.emittedAt.toISOString()
    : input.emittedAt ?? new Date().toISOString()

  return threadStreamEventSchema.parse({
    version: 1,
    workspaceId: input.workspaceId,
    threadId: input.threadId,
    seq: input.seq,
    emittedAt,
    payload: input.payload,
  })
}

export type OrderedStreamApplyResult = {
  threadId: string
  accepted: readonly ThreadStreamEvent[]
  droppedStale: number
  droppedForeign: number
  nextSeq: number
  gapDetected: boolean
  expectedSeq: number | null
}

/**
 * Apply incoming Thread stream envelopes in strict monotonic `seq` order for a
 * single `(workspaceId, threadId)` stream:
 *
 * - Rejects/counts events for any other workspace or thread (`droppedForeign`).
 * - Drops duplicate or stale events with `seq <= lastSeq` (`droppedStale`).
 * - Applies contiguous events in order; if a sequence gap is detected, stops at
 *   the gap and flags `gapDetected: true` with `expectedSeq` so the client can
 *   perform a single targeted catch-up read.
 */
export function applyOrderedThreadEvents(
  scope: { workspaceId: string; threadId: string; lastSeq: number },
  incoming: readonly ThreadStreamEvent[],
): OrderedStreamApplyResult {
  const workspaceId = normalizedUuidSchema.parse(scope.workspaceId)
  const threadId = normalizedUuidSchema.parse(scope.threadId)
  const lastSeq = z.number().int().min(0).parse(scope.lastSeq)

  let droppedForeign = 0
  let droppedStale = 0
  const candidates = new Map<number, ThreadStreamEvent>()

  for (const event of incoming) {
    const parsed = threadStreamEventSchema.safeParse(event)
    if (!parsed.success) {
      droppedForeign += 1
      continue
    }
    const item = parsed.data
    if (item.workspaceId !== workspaceId || item.threadId !== threadId) {
      droppedForeign += 1
      continue
    }
    if (item.seq <= lastSeq || candidates.has(item.seq)) {
      droppedStale += 1
      continue
    }
    candidates.set(item.seq, item)
  }

  const sortedSeqs = [...candidates.keys()].sort((a, b) => a - b)
  const accepted: ThreadStreamEvent[] = []
  let cursor = lastSeq
  let gapDetected = false
  let expectedSeq: number | null = null

  for (const seq of sortedSeqs) {
    if (seq === cursor + 1) {
      accepted.push(candidates.get(seq)!)
      cursor = seq
    } else {
      gapDetected = true
      expectedSeq = cursor + 1
      break
    }
  }

  return {
    threadId,
    accepted,
    droppedStale,
    droppedForeign,
    nextSeq: cursor,
    gapDetected,
    expectedSeq,
  }
}
