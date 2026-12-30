/** Threshold for interpreting persisted attempts from before the Eve migration. */
export const MAX_WAKE_ATTEMPTS = 8

/**
 * The 15-minute reconcile check and retryCoordinatorWakes share this predicate.
 * Only events assigned to a bot can be retried by the sweep. Exhausted events
 * stay in the inbox for the chat's next event-driven wake.
 */
export const COORDINATOR_WAKE_DUE_SQL = `"botId" IS NOT NULL AND "deliveredAt" IS NULL AND "wakeAttempts" < ${MAX_WAKE_ATTEMPTS}
  AND (tier IS NULL OR tier <> 'background') AND "nextWakeAt" <= now() AND ("wakeLeaseUntil" IS NULL OR "wakeLeaseUntil" <= now())`

/** The chats retryCoordinatorWakes visits: those with a due wake (above). */
export const COORDINATOR_WAKE_SCOPES_SQL = `SELECT DISTINCT "userId","botId" FROM coordinator_events WHERE ${COORDINATOR_WAKE_DUE_SQL}`

/** Stored input of a previously queued Coordinator deadline Workflow. */
export type WakeDeadlineTicket = {
  userId: string
  botId: string
  at: string
  events: { id: string; attempt: number; nextWakeAt: string; leaseUntil: string | null }[]
}
