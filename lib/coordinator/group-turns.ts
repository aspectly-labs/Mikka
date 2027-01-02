import { randomUUID } from 'node:crypto'
import { CodedError } from '@mikka/protocol/coded-error'
import { buildFactoryExecutionEnvelope } from '../factory/execution-envelope'
import { groupTurnRef } from '../usage-turn-ref'
import { hostedBillingScope } from '@/lib/abuse/context'
import type { Pool, PoolClient } from 'pg'
import { checkedCorrection, GroupJudgmentPendingError } from './group-correction'
import { addsNothing, mentionRoute, UnknownMentionError, type GroupMessage, type GroupRoute, type RoutingMember } from './group-routing'
import type { HostedRuntimeSnapshot } from '@/lib/subscription-model-snapshot'
import { initializeGroupDecisionTrace, recordGroupDecisionRoute, recordGroupDecisionSteps, recordGroupTraceEvent, finishGroupDecisionTrace } from './group-decision-trace'
import { recordGroupFeedback } from './group-decision-feedback'
import { groupCopy, readGroupLocale } from './group-copy'
import { openGroupTurnSession } from './group-turn-session'
import { groupChatChanged } from '@/lib/live/groups'
import { GROUP_TURN_STOP_CHANNEL, listenOn, notifyChannel, type Listener } from '@/lib/db/listen'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { bestEffortCleanup, safeErrorSummary } from '@/lib/primitives/cleanup'
import {
  closeGroupTurnSession,
  createTurnPublishers,
  GROUP_TURN_STOPPED,
  runGroupRounds,
  trackGroupGeneration,
  type GroupGenerationCounts,
  type GroupRuntime,
  type QueuedTurnRow,
} from './group-turn-rounds'

export { GROUP_TURN_STOPPED, type GroupReply, type GroupRuntime } from './group-turn-rounds'

/** How often a generation checks whether the turn was stopped when no stop push is available. */
const STOP_CHECK_MS = 1000
/** Slow fallback for best-effort subscriptions or a failed reliable-push read. */
const STOP_FALLBACK_MS = 15_000

/** Finite diagnostics only: provider errors may contain private prompts, URLs and credentials. */
export function groupGenerationFailure(error: unknown) {
  let invalidOutput = false
  const seen = new Set<unknown>()
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 8 && !seen.has(current); depth++) {
    seen.add(current)
    const value = current as { name?: string; statusCode?: number; cause?: unknown }
    if (value instanceof CodedError) return value.code
    if (value.name === 'TimeoutError') return 'generation_timeout'
    if (value.name === 'AbortError') return 'generation_aborted'
    if (value.statusCode === 401 || value.statusCode === 403) return 'generation_authentication'
    if (value.statusCode === 429) return 'generation_rate_limited'
    if (typeof value.statusCode === 'number' && value.statusCode >= 500 && value.statusCode <= 599) return 'generation_upstream'
    invalidOutput ||= ['AI_NoOutputGeneratedError', 'AI_NoObjectGeneratedError', 'AI_TypeValidationError'].includes(value.name ?? '')
    current = value.cause
  }
  return invalidOutput ? 'generation_invalid_output' : 'generation_failed_not_replayed'
}

/** Runs `work` with a signal that aborts once `stopped()` says the turn was
 * stopped. Only a latched listener on the held session, including its loss
 * notification, is reliable. It reads on pushes alone unless a read fails;
 * a successful read clears that temporary fallback. Other subscriptions keep
 * STOP_FALLBACK_MS, and no subscription keeps STOP_CHECK_MS. */
export async function untilStopped<T>(
  stopped: () => Promise<boolean>,
  options: { subscribe?: (wake: () => void) => () => void; reliable?: boolean; resubscribe?: () => Promise<((wake: () => void) => () => void) | undefined>; every?: number },
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let reliable = !!options.subscribe && options.reliable === true
  let subscribed = !!options.subscribe
  let checking = false, again = false, closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let extraUnsub: (() => void) | undefined
  const clearFallback = () => { clearInterval(timer); timer = undefined }
  const startFallback = () => {
    if (!closed && !controller.signal.aborted && timer === undefined)
      timer = setInterval(check, options.every ?? (reliable || options.subscribe ? STOP_FALLBACK_MS : STOP_CHECK_MS))
  }
  // A missing or dropped listener is retried on every read and once at setup.
  // Once it is back, the read right below is the catch-up: the stop flag is
  // latched state, so a single bounded read covers the outage window. The
  // listener counts as reliable only after that read succeeds — a failed
  // catch-up keeps the one-second cadence instead of dropping to fifteen.
  let attaching: Promise<void> | undefined
  let relatched = false
  const attach = () => attaching ??= (async () => {
    try {
      if (subscribed || !options.resubscribe) return
      const sub = await options.resubscribe().catch((error: unknown) => {
        console.warn('[coordinator/group-turns] Stop LISTEN resubscribe failed; keeping poll cadence', safeErrorSummary(error))
        return undefined
      })
      if (sub && !closed && !controller.signal.aborted) {
        subscribed = true
        relatched = true
        extraUnsub = sub(check)
      }
    } finally { attaching = undefined }
  })()
  const check = () => {
    if (closed || controller.signal.aborted) return
    if (checking) { again = true; return }
    checking = true
    void (async () => {
      try {
        if (!subscribed) await attach()
        if (closed) return
        const yes = await stopped()
        if (closed) return
        if (relatched) reliable = true
        if (reliable || yes) clearFallback()
        if (yes) controller.abort(new Error(GROUP_TURN_STOPPED))
      } catch {
        if (reliable) startFallback()
      } finally {
        checking = false
        if (again) { again = false; check() }
      }
    })()
  }
  const unsubscribe = options.subscribe?.(check) ?? (() => {})
  if (!reliable) startFallback()
  if (!subscribed && options.resubscribe) void attach().then(() => check())
  try { return await work(controller.signal) }
  finally { closed = true; again = false; clearFallback(); unsubscribe(); extraUnsub?.() }
}

/** 停止: ends the group's running and queued turns. The worker sees it, aborts the reply in flight and posts nothing more. */
export async function stopGroupTurns(client: Pick<PoolClient, 'query'>, conversationId: string, actorUserId?: string): Promise<number> {
  const { rows } = await client.query<{ messageId: string }>(`UPDATE group_turns SET status='failed',error=$2,"agentId"=NULL,"botId"=NULL,"activeRunId"=NULL,trace=trace || jsonb_build_object('status','stopped','finishedAt',now()),"updatedAt"=now()
    WHERE "conversationId"=$1 AND (status IN ('queued','running') OR error='group_judgment_pending') RETURNING "messageId"`, [conversationId, GROUP_TURN_STOPPED])
  if (rows.length) await groupChatChanged(client, conversationId)
  if (actorUserId) for (const row of rows) await recordGroupFeedback(client, { conversationId, messageId: row.messageId, userId: actorUserId, source: 'human_cancellation', kind: 'cancelled_turn' })
  // The worker holding the turn LISTENs on its direct session; this reaches it on COMMIT.
  await notifyChannel(client, GROUP_TURN_STOP_CHANNEL, rows.map(row => row.messageId))
  return rows.length
}

/** Groups with a turn still to run (queued, or running with no live worker): the minute cron resumes them. */
export async function groupsWithPendingTurns(client: Pick<PoolClient, 'query'>, limit = 20): Promise<string[]> {
  const { rows } = await client.query<{ conversationId: string }>(`SELECT "conversationId" FROM group_turns WHERE status IN ('queued','running') OR (status='failed' AND error='group_judgment_pending' AND "nextDecisionAt"<=now())
    GROUP BY "conversationId" ORDER BY min("createdAt") LIMIT $1`, [limit])
  return rows.map(row => row.conversationId)
}

export async function enqueueGroupTurn(client: PoolClient, conversationId: string, messageId: string, userId: string) {
  await client.query('INSERT INTO group_turns ("messageId","conversationId","userId") VALUES ($1,$2,$3)', [messageId, conversationId, userId])
  // Its sender drains it at once; the due timer resumes it if that request ends first.
  armDueTimerAfterCommit(client, 'run-recovery')
}

async function recoverAndReadQueuedTurn(client: PoolClient, conversationId: string): Promise<QueuedTurnRow | undefined> {
  // An unavailable routing decision has not woken a responder. Retry only
  // that judgment with bounded backoff, never an interrupted generation.
  const requeued = await client.query(`UPDATE group_turns SET status='queued',error=NULL,"nextDecisionAt"=NULL WHERE "conversationId"=$1 AND status='failed' AND error='group_judgment_pending' AND "nextDecisionAt"<=now()`, [conversationId])
  const interrupted = await client.query(`UPDATE group_turns SET "activeRunId"=NULL,status='failed',"agentId"=NULL,"botId"=NULL,error='interrupted_generation_not_replayed',trace=trace || '{"status":"failed"}'::jsonb,"updatedAt"=now() WHERE "conversationId"=$1 AND status='running'`, [conversationId])
  // Who is answering shows on the group's page (its messages read's agentStatus).
  if (requeued.rowCount || interrupted.rowCount) await groupChatChanged(client, conversationId)
  const { rows } = await client.query<QueuedTurnRow>(`SELECT t.*, m.body,m.mentions,m.position,c."workspaceId",c."createdBy",c."leadAgentId",c."leadBotId" FROM group_turns t
    JOIN conversation_messages m ON m.id=t."messageId" JOIN conversations c ON c.id=t."conversationId"
    WHERE t."conversationId"=$1 AND t.status='queued' ORDER BY m.position LIMIT 1`, [conversationId])
  return rows[0]
}

async function recordRoutingCorrectionIfNeeded(
  client: PoolClient,
  conversationId: string,
  root: QueuedTurnRow,
  input: GroupMessage,
  members: RoutingMember[],
  eligible: () => Promise<RoutingMember[]>,
  modelScope: <T>(work: () => Promise<T>, replyId?: string) => Promise<T>,
  runtime: GroupRuntime,
): Promise<void> {
  const previous = await client.query(`SELECT t."messageId",m.body,t.route FROM group_turns t JOIN conversation_messages m ON m.id=t."messageId" WHERE t."conversationId"=$1 AND m.position<$2 AND t.route IS NOT NULL AND t.status='complete' ORDER BY m.position DESC LIMIT 1`, [conversationId, root.position])
  if (!previous.rows[0]) return
  const route = previous.rows[0].route as GroupRoute
  const prior = route.responders.length === 1 && route.by !== 'mention' ? { message: previous.rows[0].body as string, responderId: route.responders[0] } : null
  const judgment = prior ? await modelScope(() => runtime.correction({ previous: prior, current: input, members })) : null
  if (judgment?.kind === 'uncertain') throw new GroupJudgmentPendingError()
  if (!prior || judgment?.kind !== 'correction') return
  // Membership mutations acquire the same row lock. Revalidate and persist
  // together so a removed member cannot become a stored correction fact.
  await client.query('BEGIN')
  try {
    await client.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE', [conversationId])
    const correction = checkedCorrection(judgment, prior, await eligible())
    if (!correction || correction === 'uncertain' || !judgment.execution) throw new GroupJudgmentPendingError()
    await client.query(`INSERT INTO group_routing_corrections ("messageId","conversationId",message,"wrongId","rightId","decisionExecution") VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [root.messageId, conversationId, correction.message, correction.wrongId, correction.rightId ?? null, JSON.stringify(judgment.execution)])
    await recordGroupFeedback(client, { conversationId, messageId: previous.rows[0].messageId, userId: root.userId, source: 'human_correction', kind: 'wrong_member', targetId: correction.rightId, sourceMessageId: root.messageId })
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error }
}

function createTurnStatusWriter(
  client: PoolClient,
  conversationId: string,
  root: QueuedTurnRow,
  eligible: () => Promise<RoutingMember[]>,
) {
  let wakeCount = 0
  return async (id: string | null) => {
    await client.query('BEGIN')
    try {
      if (id) {
        const actor = (await eligible()).find(a => a.id === id)
        if (!actor) throw Error('group_actor_no_longer_authorized')
        await recordGroupTraceEvent(client, root.messageId, { id: `wake:${++wakeCount}`, type: 'wake', memberId: id })
        const isBot = actor.memberType === 'bot'
        await client.query(`UPDATE group_turns SET "botId"=$2,"agentId"=$3,"activeRunId"=NULL,"updatedAt"=now() WHERE "messageId"=$1`, [root.messageId, isBot ? id : null, isBot ? null : id])
      } else {
        await client.query(`UPDATE group_turns SET "agentId"=NULL,"activeRunId"=NULL,"botId"=NULL,"updatedAt"=now() WHERE "messageId"=$1`, [root.messageId])
      }
      await groupChatChanged(client, conversationId)
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error }
  }
}

async function recordGroupTurnFailure(client: PoolClient, conversationId: string, messageId: string, error: unknown): Promise<'stopped' | 'failed'> {
  if (error instanceof GroupJudgmentPendingError) await recordGroupDecisionSteps(client, messageId, error.decisions, error.decisionFailure)
  // Stopped: the abort it caused is the stop, not a failure.
  if ((await client.query(`SELECT error FROM group_turns WHERE "messageId"=$1`, [messageId])).rows[0]?.error === GROUP_TURN_STOPPED) return 'stopped'
  const reason = error instanceof GroupJudgmentPendingError ? 'group_judgment_pending' : error instanceof UnknownMentionError ? 'unknown_mention' : groupGenerationFailure(error)
  await client.query(`UPDATE group_turns SET status='failed',"agentId"=NULL,"botId"=NULL,"activeRunId"=NULL,error=$2,"updatedAt"=now(),
    "decisionAttempts"="decisionAttempts"+CASE WHEN $2='group_judgment_pending' THEN 1 ELSE 0 END,
    "nextDecisionAt"=CASE WHEN $2='group_judgment_pending' AND route IS NULL THEN now()+make_interval(secs=>LEAST(900,60*power(2,LEAST("decisionAttempts",4)))::double precision) ELSE NULL END
    WHERE "messageId"=$1 AND status='running'`, [messageId, reason])
  // A pending judgment is retried at nextDecisionAt by the run-recovery due timer (#1212).
  if (reason === 'group_judgment_pending') armDueTimerAfterCommit(client, 'run-recovery')
  await bestEffortCleanup('coordinator.groupTurns.liveInvalidate', () => groupChatChanged(client, conversationId), { conversationId })
  await finishGroupDecisionTrace(client, messageId, error instanceof GroupJudgmentPendingError ? 'blocked' : 'failed')
  console.error(JSON.stringify({ event: 'group_generation_failed', reason, conversationId, messageId,
    ...(error instanceof GroupJudgmentPendingError && error.decisionFailure ? { decisionFailure: error.decisionFailure, decisionPhase: error.decisions.at(-1)?.phase } : {}),
  }))
  return 'failed'
}

function createTurnGenerator(
  client: PoolClient,
  conversationId: string,
  root: QueuedTurnRow,
  session: { assertHeld(): void },
  stopped: () => Promise<boolean>,
  stopPushed: ((wake: () => void) => () => void) | undefined,
  subscribeStops: () => Promise<((wake: () => void) => () => void) | undefined>,
  generations: GroupGenerationCounts,
  modelScope: <T>(work: () => Promise<T>, replyId?: string) => Promise<T>,
  runtime: GroupRuntime,
): GroupRuntime['generate'] {
  const selections = new Map<string, HostedRuntimeSnapshot>()
  let generationCount = 0
  return (agent, genInput) => untilStopped(stopped, { subscribe: stopPushed, reliable: !!stopPushed, resubscribe: subscribeStops }, async signal => {
    session.assertHeld()
    const withContext = { ...genInput, signal, attachmentContext: { userId: root.userId, conversationId } }
    const replyId = randomUUID()
    const generate = async (value: typeof withContext) => {
      const eventId = `generate:${++generationCount}`
      await recordGroupTraceEvent(client, root.messageId, { id: eventId, type: 'generate', memberId: agent.id })
      const reply = await trackGroupGeneration(generations, value.signal, () => runtime.generate(agent, value))
      if (addsNothing(reply.text) || !reply.text.trim()) await recordGroupTraceEvent(client, root.messageId, { id: `silent:${eventId}`, type: 'silent', memberId: agent.id })
      return { ...reply, messageId: replyId }
    }
    if (agent.memberType !== 'bot') return modelScope(() => generate(withContext), replyId)
    const { withDatabaseClient } = await import('@/lib/db')
    return withDatabaseClient(client, async () => {
      let selected = selections.get(agent.id) ?? root.modelSelections?.[agent.id]
      if (!selected) {
        if (!runtime.prepareBot) throw Error('group_bot_model_unavailable')
        const { harness, model, effort, serviceTier, pro, modelSelection, cyberAccessProgram } = await runtime.prepareBot(agent, { ownerId: root.userId, workspaceId: root.workspaceId }, client)
        selected = { harness, model, effort, serviceTier, pro, modelSelection, cyberAccessProgram }
        await client.query(`UPDATE group_turns SET "modelSelections"=jsonb_set("modelSelections",ARRAY[$2::text],$3::jsonb,true) WHERE "messageId"=$1`, [root.messageId, agent.id, JSON.stringify(selected)])
        selections.set(agent.id, selected)
      }
      return modelScope(() => generate({ ...withContext, modelRuntime: selected }), replyId)
    })
  })
}

async function saveGroupRoute(client: PoolClient, messageId: string, route: GroupRoute) {
  // Inline replies are read-only. Store the decision on the group turn
  // itself. Delegation seals its own source event after repository lookup.
  const action = route.action ?? 'reply'
  const receipt = action === 'reply' || action === 'clarify'
    ? { ...route, factoryExecution: buildFactoryExecutionEnvelope({ entrypoint: 'group_chat', action, taskStatus: 'running' }) }
    : route
  await client.query('UPDATE group_turns SET route=$2 WHERE "messageId"=$1', [messageId, JSON.stringify(receipt)])
  await recordGroupDecisionRoute(client, messageId, route)
}

/** One durable root message. A session advisory lock spans model calls, not a long
 * transaction: concurrent workers queue, while membership changes remain possible.
 * A crashed generation is marked failed on next wake, NEVER automatically replayed.
 */
export async function processGroupTurn(pool: Pool, conversationId: string, runtime: GroupRuntime, deadline = Date.now() + 220000): Promise<boolean> {
  const session = await openGroupTurnSession(pool)
  const { client } = session
  let locked = false
  let messageId: string | undefined
  const generations: GroupGenerationCounts = { started: 0, settled: 0, aborted: 0 }
  try {
    const acquired = await client.query(`SELECT pg_try_advisory_lock(hashtextextended(current_database() || '.' || current_schema() || '.group-turn.' || $1,0)) AS acquired`, [conversationId])
    session.assertHeld()
    if (!acquired.rows[0].acquired) return false
    locked = true
    const root = await recoverAndReadQueuedTurn(client, conversationId)
    if (!root) return false
    // 停止 (stopGroupTurns) moves the turn off 'running'; the worker checks before each step and while a reply generates.
    const stopped = async () => {
      if (session.isLost()) return true
      try { return (await client.query(`SELECT status FROM group_turns WHERE "messageId"=$1`, [root.messageId])).rows[0]?.status !== 'running' }
      catch (error) {
        // A known socket loss releases this worker's lock. Other SQL errors
        // are not evidence that the person pressed stop.
        if (session.isLost()) return true
        throw error
      }
    }
    // A generation is recorded under the reply it writes (group:<message>:<reply id>, the id the reply is published
    // under); routing and corrections the whole turn shares under group:<message> (lib/usage-turn-ref.ts).
    const modelScope = <T>(work: () => Promise<T>, replyId?: string) => {
      session.assertHeld()
      return hostedBillingScope.run({ workspaceId: root.workspaceId, ownerId: root.userId, turnRef: groupTurnRef(root.messageId, replyId) }, work)
    }
    messageId = root.messageId
    // Listen before the claim: a stop that commits after it is pushed to this
    // session at once. Without LISTEN the generation falls back to checking every second.
    let stops: Listener | null = null
    const subscribeStops = async () => {
      stops ??= await listenOn(client, GROUP_TURN_STOP_CHANNEL).catch((error: unknown) => {
        console.warn('[coordinator/group-turns] Stop LISTEN failed; falling back to polling', safeErrorSummary(error))
        return null
      })
      const listener = stops
      if (!listener) return undefined
      return (wake: () => void) => {
        const offStop = listener.on(root.messageId, wake), offLost = session.onLost(wake)
        return () => { offStop(); offLost() }
      }
    }
    const stopPushed = await subscribeStops()
    // Stop may commit after the queue read; it must win over this claim.
    const claimed = await client.query(`UPDATE group_turns SET status='running',"updatedAt"=now() WHERE "messageId"=$1 AND status='queued'`, [messageId])
    if (!claimed.rowCount) return true
    await groupChatChanged(client, conversationId)
    const authorized = async () => {
      if (!await runtime.authorized(root.workspaceId, root.userId)) return false
      if (root.createdBy !== root.userId && !await runtime.authorized(root.workspaceId, root.createdBy)) return false
      const member = await client.query(`SELECT 1 FROM conversation_members WHERE "conversationId"=$1 AND "memberType"='user' AND "memberId"=$2 AND "leftAt" IS NULL`, [conversationId, root.userId])
      return Boolean(member.rowCount)
    }
    const currentMembers = async () => {
      const members = (await client.query(`SELECT "memberType","memberId" FROM conversation_members WHERE "conversationId"=$1 AND "memberType" IN ('agent','bot') AND "leftAt" IS NULL ORDER BY "joinedAt","memberId"`, [conversationId])).rows
      const agents = await runtime.agents(root.createdBy, members.filter(m => m.memberType === 'agent').map(m => m.memberId), client)
      const bots = members.some(m => m.memberType === 'bot') && runtime.bots ? await runtime.bots(root.userId, root.workspaceId, members.filter(m => m.memberType === 'bot').map(m => m.memberId), client) : []
      return members.flatMap(m => { const actor = (m.memberType === 'bot' ? bots : agents).find(a => a.id === m.memberId); return actor ? [{ ...actor, ...(m.memberType === 'bot' ? { memberType: 'bot' as const } : {}) }] : [] })
    }
    const eligible = async () => await authorized() ? currentMembers() : []
    if (!await authorized()) throw new Error('group_actor_no_longer_authorized')
    const members = await currentMembers()
    const recent = await client.query(`SELECT id,"authorId" AS author,"authorType",body AS text FROM conversation_messages m WHERE "conversationId"=$1 AND
      (position<$2 OR ("authorType" IN ('agent','bot') AND "replyToId" IN (SELECT id FROM conversation_messages WHERE "conversationId"=$1 AND position<$2))) ORDER BY position DESC LIMIT 10`, [conversationId, root.position])
    await initializeGroupDecisionTrace(client, messageId, members, recent.rows.map(row => row.id).reverse())
    const input: GroupMessage = { text: root.body, mentions: root.mentions.filter(m => m.memberType === 'agent' || m.memberType === 'bot').map(m => m.memberId), recent: recent.rows.reverse().map(({ author, authorType, text }) => ({ author, text, role: authorType === 'user' ? 'user' : 'assistant' })), ...(runtime.tasks ? { tasks: await runtime.tasks({ userId: root.userId, workspaceId: root.workspaceId, conversationId }, client) } : {}) }
    // Validate before recording a correction or invoking any model.
    mentionRoute(input, members)
    await recordRoutingCorrectionIfNeeded(client, conversationId, root, input, members, eligible, modelScope, runtime)
    if (!members.length) throw new GroupJudgmentPendingError()
    const corrections = await client.query(`SELECT message,"wrongId","rightId" FROM group_routing_corrections WHERE "conversationId"=$1 ORDER BY "createdAt" DESC,"messageId" DESC LIMIT 10`, [conversationId])
    const leadId = root.leadBotId ?? root.leadAgentId
    const mentioned = mentionRoute(input, members)
    const contextCorrections = corrections.rows.reverse().map(c => ({ ...c, rightId: c.rightId ?? undefined }))
    const judgment = mentioned && !runtime.routeMention ? mentioned : await modelScope(() => (mentioned ? runtime.routeMention! : runtime.route)(input, mentioned ? members.filter(m => mentioned.responders.includes(m.id)) : members, members.some(m => m.id === leadId) ? leadId : null, contextCorrections, async (steps, policyVersion) => {
      await recordGroupDecisionSteps(client, messageId!, steps, undefined, policyVersion)
      if (await stopped()) throw new Error(GROUP_TURN_STOPPED)
    }))
    const route: GroupRoute = mentioned ? { ...judgment, by: 'mention' } : judgment
    const unknown = route.responders.filter(id => !members.some(m => m.id === id))
    if (unknown.length) throw new UnknownMentionError(unknown)
    await saveGroupRoute(client, messageId, route)
    await runGroupRounds(route, input, {
      eligible,
      stopped,
      chatUnavailableText: async () => groupCopy(await readGroupLocale(client, root.userId)).chatUnavailable,
      contribution: runtime.contribution ? (message, member, earlier) => modelScope(() => runtime.contribution!(message, member, earlier)) : undefined,
      delegate: runtime.delegate ? (reporter, delegation) => {
        session.assertHeld()
        return runtime.delegate!({ userId: root.userId, workspaceId: root.workspaceId, conversationId, messageId: messageId!, reporter, text: input.text, delegation }, client)
      } : undefined,
      generate: createTurnGenerator(client, conversationId, root, session, stopped, stopPushed, subscribeStops, generations, modelScope, runtime),
      status: createTurnStatusWriter(client, conversationId, root, eligible),
      ...createTurnPublishers(client, conversationId, root, eligible),
    }, deadline)
    const completed = await client.query(`UPDATE group_turns SET status='complete',"updatedAt"=now() WHERE "messageId"=$1 AND status='running'`, [messageId])
    if (completed.rowCount) { await groupChatChanged(client, conversationId); await finishGroupDecisionTrace(client, messageId, 'complete') }
    return true
  } catch (error) {
    if (!messageId) throw error
    if (await recordGroupTurnFailure(client, conversationId, messageId, error) === 'stopped') return true
    throw error
  } finally {
    try {
      if (locked) {
        await bestEffortCleanup(
          'coordinator.groupTurns.advisoryUnlock',
          () => client.query(`SELECT pg_advisory_unlock(hashtextextended(current_database() || '.' || current_schema() || '.group-turn.' || $1,0))`, [conversationId]),
          { conversationId },
        )
      }
    } finally { await closeGroupTurnSession(session, { conversationId, messageId }, generations) }
  }
}
