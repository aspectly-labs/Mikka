import 'server-only'
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { bots, coordinatorEvents, coordinatorMessages, coordinatorSessions, type CoordinatorEventTier } from '@/lib/db/schema'
import { visibleRuns } from '@/lib/agent-runs'
import type { IssueReader } from '@/lib/issue-visibility'
import { maskCredentials } from '@/lib/secrets/mask'
import { TRIAGE_RETRY_COOLDOWN_MS, triageDecisionReceipt, type TriageCompletion } from './triage-batch'
import { decisionTimeoutMs } from './decision-timeout'
import type { DecisionFailureReason } from './decision-failure'
import { jsonbFlagIsNotTrue } from '../primitives/jsonb-predicates'
import { botChatChanged } from '../live/chats'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { requireTaskWorkspace } from '@/lib/task-workspace'
import { ActionFailureError } from '@/lib/action-error'

/** Inbox events moved into the conversation per take. */
export const INBOX_BATCH = 50

// Every bot chats on this harness, the Coordinator included (it is a bot row,
// lib/coordinator/coordinator-bot.ts). `botId` picks the chat; each chat has
// its own conversation, memory, inbox and lease.
export const sessionOf = (userId: string, botId: string) => and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, botId))
export const messagesOf = (userId: string, botId: string) => and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId))
export const eventsOf = (userId: string, botId: string) => and(eq(coordinatorEvents.userId, userId), eq(coordinatorEvents.botId, botId))

export async function chatReader(userId: string, botId: string): Promise<Exclude<IssueReader, string>> {
  const [bot] = await db.select({ workspaceId: bots.workspaceId }).from(bots).where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1)
  if (!bot) throw new ActionFailureError('botNotFound')
  await requireTaskWorkspace(userId, bot.workspaceId)
  return { id: userId, [tokenWorkspace]: bot.workspaceId }
}

/** The person's chats (the Coordinator's among them) with events that should start a turn. */
export async function wakingChats(userId: string): Promise<(string | null)[]> {
  const rows = await db.selectDistinct({ botId: coordinatorEvents.botId }).from(coordinatorEvents).where(and(eq(coordinatorEvents.userId, userId), isNull(coordinatorEvents.deliveredAt), or(isNull(coordinatorEvents.tier), ne(coordinatorEvents.tier, 'background'))))
  return rows.map(row => row.botId)
}

export async function pendingEveDeliveryEvents(userId: string, botId: string, eventId?: string) {
  return db.select({ id: coordinatorEvents.id, workspaceId: bots.workspaceId }).from(coordinatorEvents)
    .innerJoin(bots, and(eq(bots.id, coordinatorEvents.botId), eq(bots.ownerId, coordinatorEvents.userId)))
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt),
      or(eq(coordinatorEvents.kind, 'user_message'), ne(coordinatorEvents.tier, 'background')),
      or(jsonbFlagIsNotTrue(coordinatorEvents.payload, 'planMode'), lte(coordinatorEvents.nextWakeAt, sql`now()`)),
      eventId ? eq(coordinatorEvents.id, eventId) : undefined))
    .orderBy(asc(coordinatorEvents.createdAt), asc(coordinatorEvents.id)).limit(INBOX_BATCH)
}

/** Direct user delivery first. Runtime ordering uses the last attempt, falling
 * back to original creation time. Trying a slow event advances the durable
 * cursor instead of repeatedly hiding all events after the oldest batch. */
export async function untriagedEvents(userId: string, botId: string, priorityEventId?: string) {
  const reader = await chatReader(userId, botId)
  const retryBefore = new Date(Date.now() - TRIAGE_RETRY_COOLDOWN_MS - decisionTimeoutMs())
  const events = await db.select().from(coordinatorEvents)
    .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier),
      or(eq(coordinatorEvents.kind, 'user_message'), isNull(coordinatorEvents.lastTriageAttemptAt), lt(coordinatorEvents.lastTriageAttemptAt, retryBefore))))
    .orderBy(...(priorityEventId ? [desc(eq(coordinatorEvents.id, priorityEventId))] : []), desc(eq(coordinatorEvents.kind, 'user_message')), asc(sql`coalesce(${coordinatorEvents.lastTriageAttemptAt}, ${coordinatorEvents.createdAt})`), asc(coordinatorEvents.id)).limit(INBOX_BATCH)
  const runIds = [...new Set(events.flatMap(event => event.runId ? [event.runId] : []))]
  // Reuse the existing visibility gate; teammate projections stay restricted.
  const observed = new Map((runIds.length ? await visibleRuns(reader, { runIds, limit: runIds.length, brief: true }) : [])
    .map(run => [run.id, { id: run.id, status: run.status, finishedAt: run.finishedAt }]))
  return events.map(event => ({ ...event, observedRun: event.runId ? observed.get(event.runId) ?? null : null }))
}

export async function setEventTier(id: string, tier: CoordinatorEventTier, scope: { userId: string; botId: string }): Promise<boolean> {
  const applied = await db.update(coordinatorEvents).set({ tier }).where(and(eq(coordinatorEvents.id, id), isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier), eventsOf(scope.userId, scope.botId))).returning({ id: coordinatorEvents.id })
  if (applied.length) await botChatChanged(db, scope.userId, scope.botId)
  return applied.length === 1
}

type TriageEventRecord = typeof coordinatorEvents.$inferSelect

export async function claimTriageAttempt(event: TriageEventRecord, scope: { userId: string; botId: string }): Promise<Date | null> {
  const now = new Date(), retryBefore = new Date(now.getTime() - TRIAGE_RETRY_COOLDOWN_MS - decisionTimeoutMs())
  const [claimed] = await db.update(coordinatorEvents).set({ lastTriageAttemptAt: now })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id), ne(coordinatorEvents.kind, 'user_message'),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier),
      event.lastTriageAttemptAt ? sql`date_trunc('milliseconds', ${coordinatorEvents.lastTriageAttemptAt}) = ${event.lastTriageAttemptAt}` : isNull(coordinatorEvents.lastTriageAttemptAt),
      or(isNull(coordinatorEvents.lastTriageAttemptAt), lt(coordinatorEvents.lastTriageAttemptAt, retryBefore))))
    .returning({ attemptedAt: coordinatorEvents.lastTriageAttemptAt })
  return claimed?.attemptedAt ?? null
}

/** Winning attempt and the exact event payload must still match. Persisting the
 * actual host receipt with the tier does not turn that choice into permission. */
export async function completeTriageAttempt(event: TriageEventRecord & { observedRun?: { id: string; status: string; finishedAt: Date | string | null } | null }, scope: { userId: string; botId: string }, attemptedAt: Date, judgment: TriageCompletion): Promise<boolean> {
  const receipt = triageDecisionReceipt(event, attemptedAt, judgment)
  const applied = await db.update(coordinatorEvents).set({ tier: judgment.tier, triageDecision: receipt })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id), eq(coordinatorEvents.kind, event.kind),
      event.runId ? eq(coordinatorEvents.runId, event.runId) : isNull(coordinatorEvents.runId),
      event.issueId ? eq(coordinatorEvents.issueId, event.issueId) : isNull(coordinatorEvents.issueId),
      // pg Date values expose milliseconds, whereas default now() can contain
      // microseconds. Compare the same observable precision, not a rounded
      // parameter against the full timestamp (which would reject real events).
      sql`date_trunc('milliseconds', ${coordinatorEvents.createdAt}) = ${event.createdAt}`,
      eq(coordinatorEvents.payload, event.payload), eq(coordinatorEvents.lastTriageAttemptAt, attemptedAt),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier)))
    .returning({ id: coordinatorEvents.id })
  if (applied.length) await botChatChanged(db, scope.userId, scope.botId)
  return applied.length === 1
}

export async function recordTriageFailure(event: TriageEventRecord, scope: { userId: string; botId: string }, attemptedAt: Date, reason: DecisionFailureReason): Promise<void> {
  await db.update(coordinatorEvents).set({ triageDecision: sql`coalesce(${coordinatorEvents.triageDecision}, '{}'::jsonb) || ${JSON.stringify({ lastErrorReason: reason, lastErrorAt: attemptedAt.toISOString() })}::jsonb` })
    .where(and(eventsOf(scope.userId, scope.botId), eq(coordinatorEvents.id, event.id),
      eq(coordinatorEvents.lastTriageAttemptAt, attemptedAt), eq(coordinatorEvents.payload, event.payload),
      isNull(coordinatorEvents.deliveredAt), isNull(coordinatorEvents.tier)))
}

/**
 * 重新发送 on a failed message: marks it retried (`mikkaRetried`) and sends its
 * text again in one transaction, so the chat and the model's history keep only
 * the new attempt. The mark is set only on this person's own user message in
 * this chat that carries a failure; any other position is ignored and the send
 * goes ahead as an ordinary message, saying nothing about what that position
 * holds. The message and its failure stay stored. A message already retried
 * (a double click, two sends at once) sends nothing more: null.
 */
export async function sendRetryOf<T>(userId: string, botId: string, position: number, send: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T | null> {
  return db.transaction(async tx => {
    const target = sql`"userId"=${userId} AND "botId"=${botId}::uuid AND position=${position} AND message->>'role'='user' AND message ? 'mikkaFailure'`
    // The row lock makes a second send wait, then find the mark and stop.
    const marked = await tx.execute(sql`UPDATE ${coordinatorMessages} SET message = message || '{"mikkaRetried":true}'::jsonb
      WHERE ${target} AND NOT message ? 'mikkaRetried' RETURNING position`)
    if (!marked.rows.length && (await tx.execute(sql`SELECT 1 FROM ${coordinatorMessages} WHERE ${target} AND message ? 'mikkaRetried'`)).rows.length) return null
    return send(tx)
  })
}

/** Rewrites the memory with `edit`, under a row lock so two edits do not lose each other. */
export async function editMemory<T>(userId: string, edit: (memory: string) => { memory: string; result: T } | { error: string }, botId: string): Promise<T | { error: string }> {
  return db.transaction(async tx => {
    await tx.insert(coordinatorSessions).values({ userId, botId }).onConflictDoNothing()
    const [session] = await tx.select({ memory: coordinatorSessions.memory }).from(coordinatorSessions)
      .where(sessionOf(userId, botId)).for('update')
    const outcome = edit(session?.memory ?? '')
    if ('error' in outcome) return outcome
    // A credential never persists in memory.
    await tx.update(coordinatorSessions).set({ memory: maskCredentials(outcome.memory), updatedAt: new Date() }).where(sessionOf(userId, botId))
    return outcome.result
  })
}

/** The reasoning text of this person's stored messages at `positions` in one chat, in order; stored messages are already masked (appendMessages). */
export async function storedReasoning(userId: string, botId: string, positions: readonly number[]): Promise<string[]> {
  await chatReader(userId, botId)
  if (!positions.length) return []
  const rows = await db.select({ message: coordinatorMessages.message }).from(coordinatorMessages)
    .where(and(messagesOf(userId, botId), inArray(coordinatorMessages.position, [...positions]))).orderBy(asc(coordinatorMessages.position))
  return rows.flatMap(({ message }) => message.role === 'assistant' && Array.isArray(message.content)
    ? (message.content as { type?: unknown; text?: unknown }[]).flatMap(part => part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim() ? [part.text] : [])
    : [])
}
