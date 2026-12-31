import { defaultModelAvailable } from '@/lib/default-model'
import 'server-only'
import { releaseAttention } from '@/lib/attention/store'
import { claimTriageAttempt, completeTriageAttempt, pendingEveDeliveryEvents, recordTriageFailure, setEventTier, untriagedEvents, wakingChats } from './triage-store'
import { invokeDecision } from '@/lib/coordinator/decide'
import { decisionTimeoutMs } from './decision-timeout'
import { tierFromDecision, triageQuestions, triageInput } from '@/lib/coordinator/triage'
import { runTestFixture } from '@/lib/run-test-fixture'
import { runTriageBatch, TRIAGE_BATCH_BUDGET_MS } from './triage-batch'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { coordinatorBot } from './coordinator-bot'
import { COORDINATOR_WAKE_SCOPES_SQL } from './wake-recovery'
import { deliverRunCompletion } from './run-completion-delivery'
import { verifiedCiSuiteTransport } from './ci-suite-transport'
import { decisionFailureScope, recordDecisionFailure, type DecisionFailureReason } from './decision-failure'


/**
 * Whether this chat can use a configured default or its own selected
 * credential. Elsewhere, events still collect in the inbox and wait.
 */
export async function coordinatorEnabled(ownerId?: string, botId: string | null = null): Promise<boolean> {
  if (ownerId && botId && await (await import('../threads/device-models')).hasDeviceForeman(ownerId, botId)) return true
  if (runTestFixture('mock') !== undefined || await defaultModelAvailable(ownerId)) return true
  return ownerId ? (await import('./model-ready')).botModelReady(ownerId, botId) : false
}

/** Missing model answers stay pending except for host-verified failed run completions. */
export async function triageInbox(userId: string, botId: string, signal = new AbortController().signal, wakeDeadline = Infinity, priorityEventId?: string): Promise<void> {
  'use step'
  const { hostedBillingScope } = await import('@/lib/abuse/context')
  const { executionWorkspace } = await import('@/lib/execution-settings')
  const scope = { userId, botId }
  // Stop admitting work at the batch deadline; an admitted call owns its full transport timeout.
  const deadline = Date.now() + TRIAGE_BATCH_BUDGET_MS
  const outcome = await runTriageBatch(await untriagedEvents(userId, botId, priorityEventId), {
    canClassify: () => Date.now() < deadline && Date.now() + decisionTimeoutMs() <= wakeDeadline,
    claim: event => claimTriageAttempt(event, scope),
    deliverUser: event => setEventTier(event.id, 'attention', scope),
    deliverCompletion: event => deliverRunCompletion(pool, event, scope, workspacePool),
    // Signed-webhook, source-bound CI result is transport, not another model
    // decision. The Bot sees it as a new turn after the outbox commits.
    deliverCiSuite: event => verifiedCiSuiteTransport(event)
      ? setEventTier(event.id, 'result', scope) : Promise.resolve(false),
    classify: async (event, signal) => {
      const diagnostics: { reason?: DecisionFailureReason } = {}
      try {
        const result = await decisionFailureScope.run(diagnostics, async () => hostedBillingScope.run({workspaceId:await executionWorkspace(userId,botId),ownerId:userId},()=>invokeDecision('triage', triageInput(event), triageQuestions(event), signal)))
        return { tier: tierFromDecision(result?.answers.get('tier')), execution: result?.execution ?? null, errorReason: diagnostics.reason }
      } catch {
        if (!diagnostics.reason) recordDecisionFailure('triage', 'classification_failed')
        return { tier: null, execution: null, errorReason: diagnostics.reason ?? 'classification_failed' as const }
      }
    },
    recordFailure: (event, attemptedAt, reason) => recordTriageFailure(event, scope, attemptedAt, reason),
    complete: (event, attemptedAt, judgment) => completeTriageAttempt(event, scope, attemptedAt, judgment),
    observe: (event, judgment, application) => console.info('Coordinator model judgment observed', { eventId: event.id, ...judgment.execution, application }),
  }, signal)
  for (const eventId of outcome.pending) console.error('Coordinator event judgment pending', { eventId })
}

/**
 * Hands over the next waiting matter from connected apps (a snooze that is
 * due included) to the Coordinator, then triages the inbox and starts a turn
 * for each of the person's chats (the Coordinator's and any bot's) unless all
 * that waits there is background. Call it after the event is committed.
 * Claimed batches also get a durable deadline. The independent sweep still
 * repairs the commit-to-start gap and workflow infrastructure failures.
 */
export async function wakeCoordinator(userId: string, signal?: AbortSignal): Promise<void> {
  try {
    await releaseAttention(userId)
    let chats = await wakingChats(userId)
    if (chats.includes(null)) {
      // Only unassigned legacy work needs the original personal Bot. A wake for
      // an already-addressed team Bot must not create a personal Bot or Environment.
      let backfilled = false
      try {
        await coordinatorBot(userId, null)
        backfilled = true
      } catch (error) {
        // Legacy null-bot personal backfill failure must not prevent waking already-addressed team bots.
        // Name and code only: messages can carry chat or database content.
        console.error('Failed to backfill legacy personal Coordinator bot', {
          name: error instanceof Error ? error.name : typeof error,
          code: (error as { code?: unknown } | null)?.code,
        })
      }
      if (backfilled) chats = await wakingChats(userId)
    }
    for (const botId of chats) {
      if (signal?.aborted) break
      if (!botId) continue
      if (await coordinatorEnabled(userId, botId)) await wakeChat({ userId, botId }, signal)
    }
  } catch (error) {
    // Name and code only: messages can carry chat or database content.
    console.error('Failed to wake the Coordinator', { name: error instanceof Error ? error.name : typeof error, code: (error as { code?: unknown } | null)?.code })
  }
}

/** Product outbox delivery only. eve owns turn queueing, retry and recovery. */
async function wakeChat(scope: { userId: string; botId: string }, signal?: AbortSignal, deadline = Infinity, eventId?: string) {
  await triageInbox(scope.userId,scope.botId,signal,deadline,eventId)
  if (signal?.aborted) return 'deferred' as const
  const events = await pendingEveDeliveryEvents(scope.userId, scope.botId, eventId)
  if (!events.length) return 'deferred' as const
  const { sendEveEvent } = await import('../eve/server-client')
  let started = false
  for (const event of events) {
    if (signal?.aborted) return 'deferred' as const
    try {
      const delivery = await sendEveEvent({ ownerId: scope.userId, botId: scope.botId, workspaceId: event.workspaceId, surface: 'web' }, event.id, { signal, deadline })
      if (!delivery?.deferred) started = true
    } catch (error) {
      // A cancelled/expired transport is not a delivery failure of the event:
      // its durable outbox row is still undelivered and the same eventId is
      // retried by the existing reconciliation path.
      const name = error instanceof Error ? error.name : ''
      if (signal?.aborted || name === 'AbortError' || name === 'TimeoutError') return 'deferred' as const
      throw error
    }
  }
  return started ? 'started' as const : 'deferred' as const
}

/** Compatibility entry for previously queued wake deadlines; no turn lease survives. */
export async function recoverWakeDeadline(ticket: import('./wake-recovery').WakeDeadlineTicket): Promise<null> {
  await wakeCoordinator(ticket.userId)
  return null
}

/** Existing source-outbox reconciliation; never inspects or restarts an eve workflow. */
export async function retryCoordinatorWakes(deadline = Date.now()+45_000) {
  const counts = {due:0,started:0,deferred:0,failed:0,exhausted:0,interrupted:0}
  const scopes = (await pool.query<{userId:string;botId:string}>(COORDINATOR_WAKE_SCOPES_SQL)).rows
  counts.due = scopes.length
  for (const [index, scope] of scopes.entries()) {
    if (Date.now()>=deadline || !await coordinatorEnabled(scope.userId,scope.botId)) {counts.deferred++;continue}
    const remaining = deadline - Date.now()
    if (remaining <= 0) {counts.deferred++;continue}
    const signal = AbortSignal.timeout(Math.min(remaining, 2_147_483_647))
    try { counts[await wakeChat(scope, signal, deadline)]++ } catch {counts.failed++}
    // The timeout signal is authoritative: it can fire in the same wall-clock
    // millisecond before Date.now() reaches the epoch deadline.
    if (signal.aborted) {
      counts.deferred += scopes.length - index - 1
      break
    }
  }
  return counts
}

export async function replayCoordinatorWake(eventId:string, signal?: AbortSignal) {
  if (signal?.aborted) return false
  const eventScope = async () => (await pool.query<{userId:string;botId:string|null}>('SELECT "userId","botId" FROM coordinator_events WHERE id=$1 AND "deliveredAt" IS NULL',[eventId])).rows[0]
  let row = await eventScope()
  if (row && !row.botId) {
    await coordinatorBot(row.userId, null)
    row = await eventScope()
  }
  if (!row?.botId || signal?.aborted || !await coordinatorEnabled(row.userId, row.botId)) return false
  return await wakeChat({ userId: row.userId, botId: row.botId }, signal, Infinity, eventId) === 'started'
}
