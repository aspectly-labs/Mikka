import { defaultModelAvailable } from '@/lib/default-model'
import 'server-only'
import { releaseAttention } from '@/lib/attention/store'
import { claimTriageAttempt, completeTriageAttempt, recordTriageFailure, setEventTier, untriagedEvents, wakingChats } from '@/lib/coordinator/store'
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
    // Resolving the Coordinator first moves any of its chat still stored the old way onto its personal Coordinator.
    // A person with no workspace to resolve has no Coordinator turn to start; their bots still wake.
    await coordinatorBot(userId, null).catch(() => undefined)
    await releaseAttention(userId)
    for (const botId of await wakingChats(userId)) {
      if (signal?.aborted) break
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
  const { rows: events } = await pool.query<{ id: string; workspaceId: string }>(`
    SELECT e.id, b."workspaceId" FROM coordinator_events e
    JOIN bots b ON b.id = e."botId" AND b."ownerId" = e."userId"
    WHERE e."userId" = $1 AND e."botId" = $2 AND e."deliveredAt" IS NULL
      AND (e.kind = 'user_message' OR (e.tier IS NOT NULL AND e.tier <> 'background'))
      AND (e.payload->>'planMode' IS DISTINCT FROM 'true' OR e."nextWakeAt" <= now())
      AND ($3::uuid IS NULL OR e.id = $3::uuid)
    ORDER BY e."createdAt", e.id LIMIT 50`, [scope.userId, scope.botId, eventId ?? null])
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
  for (const scope of scopes) {
    if (Date.now()>=deadline || !await coordinatorEnabled(scope.userId,scope.botId)) {counts.deferred++;continue}
    const remaining = deadline - Date.now()
    if (remaining <= 0) {counts.deferred++;continue}
    try { counts[await wakeChat(scope, AbortSignal.timeout(Math.min(remaining, 2_147_483_647)), deadline)]++ } catch {counts.failed++}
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
