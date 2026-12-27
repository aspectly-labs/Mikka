/** Historical SQL fixtures only. Production runtime state is owned by eve. */
import { captureRunFailure, readRunFailure, type RunFailure } from '@mikka/protocol/run-failure'
import { APP_BUILD } from '@/lib/app-build'
import { sourcedEventMessage } from '@/lib/coordinator/message-safety'
import { assertCredentialSafeChat } from '@/lib/credentials/chat-guard'
import { credentialMasker, maskCredentials, maskDeep } from '@/lib/secrets/mask'
import 'server-only'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm'
import type { ModelMessage } from 'ai'
import { db } from '@/lib/db'
import { coordinatorSessionChanged } from '@/lib/live/coordinator-session'
import { wakeTokens, wakeWorkflowAfterCommit } from '@/lib/workflow-wake'
import { COORDINATOR_LEASE_CHANNEL } from '@/lib/db/listen'
import { coordinatorEvents, coordinatorMessages, coordinatorSessions } from '@/lib/db/schema'
import { eventPrompt } from '@/lib/coordinator/context'
import { coordinatorLeaseActive } from '@/lib/coordinator/lease'
import type { ScheduledRead } from '@/lib/schedules/contract'
import { scheduledInbox, type Occurrence } from '@/lib/schedules/store'
import { botChatChanged } from '@/lib/live/chats'

export * from '@/lib/coordinator/store'

const LEASE_MS = 10 * 60_000
const INBOX_BATCH = 50
type Executor = Pick<typeof db, 'select' | 'insert' | 'execute'>
const sessionOf = (userId: string, botId: string) => and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, botId))
const messagesOf = (userId: string, botId: string) => and(eq(coordinatorMessages.userId, userId), eq(coordinatorMessages.botId, botId))
const eventsOf = (userId: string, botId: string) => and(eq(coordinatorEvents.userId, userId), eq(coordinatorEvents.botId, botId))
const wakingEvent = and(isNull(coordinatorEvents.deliveredAt), or(eq(coordinatorEvents.kind, 'user_message'), and(isNotNull(coordinatorEvents.tier), ne(coordinatorEvents.tier, 'background'))))

async function nextPosition(executor: Executor, userId: string, botId: string): Promise<number> {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bot-chat:${userId}:${botId}`},0))`)
  const [row] = await executor.select({ last: sql<number>`coalesce(max(${coordinatorMessages.position}), 0)` })
    .from(coordinatorMessages).where(messagesOf(userId, botId))
  return Number(row?.last ?? 0) + 1
}

export interface InboxTake {
  held: boolean
  added: number
  taskEventId?: string
  sourceEventId?: string
  scheduledRead?: ScheduledRead
}

export async function takeInbox(userId: string, holder: string, botId: string): Promise<InboxTake> {
  return db.transaction(async tx => {
    const now = new Date()
    await tx.insert(coordinatorSessions).values({ userId, botId }).onConflictDoNothing()
    const [previousLease] = await tx.select({ leaseHolder: coordinatorSessions.leaseHolder, leaseUntil: coordinatorSessions.leaseUntil })
      .from(coordinatorSessions).where(sessionOf(userId, botId)).for('update')
    const taken = await tx.update(coordinatorSessions)
      .set({ leaseHolder: holder, leaseUntil: new Date(now.getTime() + LEASE_MS), updatedAt: now })
      .where(and(sessionOf(userId, botId), or(isNull(coordinatorSessions.leaseUntil), lt(coordinatorSessions.leaseUntil, now), eq(coordinatorSessions.leaseHolder, holder))))
      .returning({ userId: coordinatorSessions.userId })
    if (!taken.length) return { held: false, added: 0 }
    if (!coordinatorLeaseActive(previousLease, now) || previousLease?.leaseHolder !== holder) {
      await botChatChanged(tx, userId, botId)
      await tx.execute(sql`SELECT pg_notify(${COORDINATOR_LEASE_CHANNEL}, ${botId})`)
    }
    await coordinatorSessionChanged(tx, userId, botId)
    const candidates = await tx.select().from(coordinatorEvents).where(and(eventsOf(userId, botId), wakingEvent))
      .orderBy(asc(coordinatorEvents.createdAt)).limit(INBOX_BATCH)
    const scheduledCandidate = candidates[0]?.payload.source === 'schedule_due' ? candidates[0] : undefined
    const scheduledRow = scheduledCandidate
      ? (await tx.execute(sql`SELECT o.* FROM schedule_occurrences o JOIN user_schedules s ON s.id=o.schedule_id WHERE o.event_id=${scheduledCandidate.id} AND s.owner_id=${userId} AND s.bot_id=${botId}::uuid LIMIT 1`)).rows[0] as (Omit<Occurrence, 'lease_until'> & { lease_until: string | Date | null }) | undefined
      : undefined
    const scheduledUntil = scheduledRow?.lease_until == null
      ? null
      : scheduledRow.lease_until instanceof Date ? scheduledRow.lease_until : coordinatorSessions.leaseUntil.mapFromDriverValue(scheduledRow.lease_until) as Date
    const scheduled = !scheduledRow?.event_id ? null : !scheduledUntil || !Number.isFinite(scheduledUntil.getTime())
      ? { eventId: scheduledRow.event_id, scope: null } : scheduledInbox({ ...scheduledRow, lease_until: scheduledUntil }, now)
    if (scheduled && !scheduled.scope) {
      await tx.update(coordinatorEvents).set({ deliveredAt: now, tier: 'background' }).where(eq(coordinatorEvents.id, scheduled.eventId))
      return { held: true, added: 0 }
    }
    const scheduledRead = scheduled?.scope ?? undefined
    const eligible = candidates.filter(event => event.payload.source !== 'schedule_due' || event.id === scheduledCandidate?.id)
    const direct = eligible.filter(event => event.kind === 'user_message')
    const pool = direct.length ? direct : eligible
    const taskIndex = pool.findIndex(event => event.kind === 'user_message' && event.payload.taskDestination !== undefined)
    let due = scheduledRead ? [scheduledCandidate!] : taskIndex < 0 ? [...pool] : taskIndex === 0 ? pool.slice(0, 1) : pool.slice(0, taskIndex)
    if (!due.length) return { held: true, added: 0 }
    let taskEventId = due.length === 1 && due[0].kind === 'user_message' && due[0].payload.taskDestination !== undefined ? due[0].id : undefined
    const source = due.findLast(event => event.kind === 'user_message' && event.payload.postedToChat !== true)
      ?? due.findLast(event => event.kind === 'user_message')
    let sourceEventId = scheduled ? undefined : source?.id
    if (!scheduled && source?.payload.retry === true && source.payload.postedToChat === true) {
      const [original] = await tx.select({ id: coordinatorEvents.id, payload: coordinatorEvents.payload }).from(coordinatorMessages)
        .innerJoin(coordinatorEvents, and(eventsOf(userId, botId), eq(coordinatorEvents.kind, 'user_message'),
          isNotNull(coordinatorEvents.deliveredAt), sql`${coordinatorEvents.id}::text = ${coordinatorMessages.message}->'mikkaUserEvent'->>'id'`))
        .where(and(messagesOf(userId, botId), sql`${coordinatorMessages.message}->>'role' = 'user'`)).orderBy(desc(coordinatorMessages.position)).limit(1)
      if (original) {
        sourceEventId = original.id
        if (original.payload.taskDestination !== undefined) { taskEventId = original.id; due = [source] }
      }
    }
    const backgroundLimit = Boolean(taskEventId) || Boolean(scheduled) || due.some(event => event.kind === 'user_message') ? 0 : INBOX_BATCH - due.length
    const background = backgroundLimit ? await tx.select().from(coordinatorEvents)
      .where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt), notInArray(coordinatorEvents.id, due.map(event => event.id)), eq(coordinatorEvents.tier, 'background')))
      .orderBy(asc(coordinatorEvents.createdAt)).limit(backgroundLimit) : []
    const events = [...due.slice(0, INBOX_BATCH), ...background.slice(0, Math.max(0, INBOX_BATCH - due.length))]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    if (!events.length) return { held: true, added: 0 }
    const chatEvents = events.filter(event => !(event.kind === 'user_message' && event.payload.postedToChat === true))
    const first = await nextPosition(tx, userId, botId)
    if (chatEvents.length) {
      await tx.insert(coordinatorMessages).values(chatEvents.map((event, index) => ({
        id: crypto.randomUUID(), userId, botId, position: first + index,
        message: maskDeep(sourcedEventMessage({ ...event, deliveredAt: now }, scheduledRead
          ? `[Scheduled read-only task] The person requested this stored task for now: ${scheduledRead.prompt}\nUse only the available allowed read tools. Do not create or change anything, request approval, schedule more work, or claim an external write. Return the result for this original chat.`
          : eventPrompt(event)), credentialMasker),
      })))
      await botChatChanged(tx, userId, botId)
    }
    await tx.update(coordinatorEvents).set({ deliveredAt: now }).where(inArray(coordinatorEvents.id, events.map(event => event.id)))
    return {
      held: true, added: events.length,
      ...(taskEventId ? { taskEventId } : {}),
      ...(sourceEventId ? { sourceEventId } : {}),
      ...(scheduledRead ? { scheduledRead } : {}),
    }
  })
}

export async function releaseLease(userId: string, holder: string, botId: string): Promise<void> {
  const released = await db.update(coordinatorSessions).set({ leaseHolder: null, leaseUntil: null, updatedAt: new Date() })
    .where(and(sessionOf(userId, botId), eq(coordinatorSessions.leaseHolder, holder))).returning({ userId: coordinatorSessions.userId })
  if (!released.length) return
  await botChatChanged(db, userId, botId)
  await coordinatorSessionChanged(db, userId, botId)
  wakeWorkflowAfterCommit(db, wakeTokens.coordinatorWake(userId, botId))
}

export async function appendMessages(userId: string, holder: string, unmasked: ModelMessage[], warning: string | null = null, botId: string, streamId?: string, stopped = false): Promise<number> {
  const messages = maskDeep(unmasked, credentialMasker)
  await assertCredentialSafeChat(userId, messages)
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT 1 FROM coordinator_sessions WHERE "userId"=${userId} AND "botId"=${botId}::uuid FOR UPDATE`)
    const first = await nextPosition(tx, userId, botId)
    if (messages.length) {
      await tx.insert(coordinatorMessages).values(messages.map((message, index) => {
        const { mikkaStreamId: _s, mikkaStopped: _st, mikkaFailure: _f, mikkaFailureDetails: _d, mikkaRetried: _r, mikkaScheduleResult: _sc, mikkaDisplay: _di, mikkaEvent: _e, mikkaUserEvent: _u, ...plain } = message as unknown as Record<string, unknown>
        const stop = stopped && index === messages.length - 1 && message.role === 'assistant'
        return { id: crypto.randomUUID(), userId, botId, position: first + index,
          message: { ...plain, ...(message.role === 'assistant' && streamId ? { mikkaStreamId: streamId } : {}), ...(stop ? { mikkaStopped: true } : {}) } }
      }))
      await botChatChanged(tx, userId, botId)
    }
    const now = new Date()
    const renewed = await tx.update(coordinatorSessions).set({ leaseUntil: new Date(now.getTime() + LEASE_MS), lastError: warning && maskCredentials(warning), lastErrorAt: warning ? now : null, lastFailure: warning ? captureRunFailure(new Error(warning), { runId: holder, appVersion: APP_BUILD }) : null, updatedAt: now })
      .where(and(sessionOf(userId, botId), eq(coordinatorSessions.leaseHolder, holder))).returning({ userId: coordinatorSessions.userId })
    if (messages.length || renewed.length) await coordinatorSessionChanged(tx, userId, botId)
    return first + messages.length - 1
  })
}

export async function failTurn(userId: string, holder: string, error: string, botId: string, failureDetails?: RunFailure): Promise<void> {
  const reason = maskCredentials(error).slice(0, 1000)
  const failure = readRunFailure(maskDeep(captureRunFailure(failureDetails ? { failureDetails } : new Error(reason), { runId: holder, appVersion: APP_BUILD }), credentialMasker))
  await db.transaction(async tx => {
    const released = await tx.update(coordinatorSessions).set({ leaseHolder: null, leaseUntil: null, lastError: reason, lastErrorAt: new Date(), lastFailure: failure, updatedAt: new Date() })
      .where(and(sessionOf(userId, botId), eq(coordinatorSessions.leaseHolder, holder))).returning({ userId: coordinatorSessions.userId })
    if (!released.length) return
    await botChatChanged(tx, userId, botId)
    await coordinatorSessionChanged(tx, userId, botId)
    wakeWorkflowAfterCommit(tx, wakeTokens.coordinatorWake(userId, botId))
    await tx.execute(sql`UPDATE coordinator_messages SET message = message || jsonb_build_object('mikkaFailure', ${reason}::text, 'mikkaFailureDetails', ${JSON.stringify(failure)}::jsonb)
      WHERE "userId"=${userId} AND "botId"=${botId}::uuid AND message->>'role'='user'
        AND position=(SELECT max(position) FROM coordinator_messages WHERE "userId"=${userId} AND "botId"=${botId}::uuid)`)
  })
}

export async function retryFailedTurn(userId: string, botId: string): Promise<boolean> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT 1 FROM coordinator_sessions WHERE "userId"=${userId} AND "botId"=${botId}::uuid FOR UPDATE`)
    const [session] = await tx.select().from(coordinatorSessions).where(sessionOf(userId, botId)).limit(1)
    if (!session || coordinatorLeaseActive(session)) return false
    let failure = session.lastError && session.lastErrorAt ? session.lastErrorAt.toISOString() : null
    if (!failure) {
      const [last] = await tx.select({ position: coordinatorMessages.position, role: sql<string>`${coordinatorMessages.message}->>'role'` })
        .from(coordinatorMessages).where(messagesOf(userId, botId)).orderBy(desc(coordinatorMessages.position)).limit(1)
      const waiting = await tx.select({ id: coordinatorEvents.id }).from(coordinatorEvents).where(and(eventsOf(userId, botId), isNull(coordinatorEvents.deliveredAt))).limit(1)
      if (last?.role === 'user' && !waiting.length) failure = `unanswered:${last.position}`
    }
    if (!failure) return false
    const inserted = await tx.insert(coordinatorEvents).values({
      id: crypto.randomUUID(), userId, botId, kind: 'user_message', issueId: null, runId: null,
      dedupeKey: `turn_retry:${userId}:${botId}:${failure}`,
      payload: { text: '', postedToChat: true, retry: true },
    }).onConflictDoNothing({ target: coordinatorEvents.dedupeKey }).returning({ id: coordinatorEvents.id })
    if (inserted.length) await botChatChanged(tx, userId, botId)
    return inserted.length === 1
  })
}
