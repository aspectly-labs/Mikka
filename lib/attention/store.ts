import 'server-only'
import { and, desc, eq, gte, inArray, lte, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { randomUUID } from 'node:crypto'
import { db } from '@/lib/db'
import { attentionLog, attentionMatters, attentionSettings, coordinatorEvents, type AttentionMatterState } from '@/lib/db/schema'
import type { ExternalNotification } from '@/lib/suggestions/notification'
import { BUDGET_WINDOW_MS, budgetState, type BudgetKind } from './budget'
import { mergeEvidence, notice, stateAfterNotice, type BudgetView, type HandoffPayload, type ItemEvidence } from './handoff'
import { interruptInput, interruptQuestions, nextHandoffInput, nextHandoffQuestions, readInterrupt, readNextHandoff, readSettle, settleInput, settleQuestions, UNDECIDED_RETRY_MS, type MatterBrief, type NotifyHistory } from './interrupt'
import type { DecisionAnswer, DecisionQuestion } from '@/lib/coordinator/decision'
import { safeErrorSummary } from '../primitives/cleanup'
import type { MatterContext } from './judgment'
import type { Score } from './score'

// The person's matters from connected apps, their two budgets and the
// Coordinator's decisions (R-20). Ingest records a notice on its matter; a
// matter the Decisions API said to hand over waits until the handoff budget allows it and no
// other matter is in the Coordinator's hands, then goes over as a hidden
// `matter_handoff` event. The Coordinator records notify, quiet, snooze or
// handled with record_attention. Nothing is dropped: a matter that cannot go
// over now keeps waiting.

/** Recent matters the judgment may link a notice to. */
const MATTERS_FOR_JUDGMENT = 10
const MATTERS_DAYS = 60
/** A matter in the Coordinator's hands this long without a decision is settled by the Decisions API, so the next one can go over. */
const HANDED_STALE_MS = 30 * 60_000

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Matter = typeof attentionMatters.$inferSelect

async function lock(tx: Tx, userId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`attention:${userId}`}, 0))`)
}

/** The person's switch; on unless they turned it off. */
async function attentionEnabled(userId: string, executor: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [row] = await executor.select({ enabled: attentionSettings.enabled }).from(attentionSettings).where(eq(attentionSettings.userId, userId)).limit(1)
  return row?.enabled ?? true
}

/** Turns matters from connected apps on or off. Off settles what waits as quiet; 建议 keeps filling either way. */
export async function setAttentionEnabled(userId: string, enabled: boolean, executor: Pick<typeof db, 'transaction'> = db): Promise<void> {
  await executor.transaction(async tx => {
    await lock(tx, userId)
    await tx.insert(attentionSettings).values({ userId, enabled }).onConflictDoUpdate({ target: attentionSettings.userId, set: { enabled, updatedAt: new Date() } })
    if (enabled) return
    const settled = await tx.update(attentionMatters).set({ state: 'quiet', reason: 'the person turned matters off', updatedAt: new Date() })
      .where(and(eq(attentionMatters.userId, userId), inArray(attentionMatters.state, ['waiting', 'snoozed']))).returning({ id: attentionMatters.id })
    if (settled.length) await tx.insert(attentionLog).values(settled.map(row => ({ id: randomUUID(), userId, matterId: row.id, action: 'quiet' as const, spends: false, reason: 'the person turned matters off' })))
  })
}

/** Ingest reads up to 11 matters per notification. Evidence and assessment stay in the database (#1212). */
const judgmentColumns = {
  id: attentionMatters.id, title: attentionMatters.title, level: attentionMatters.level, state: attentionMatters.state, reason: attentionMatters.reason,
}
const briefColumns = {
  ...judgmentColumns,
  personAsked: attentionMatters.personAsked, recheck: attentionMatters.recheck, updatedAt: attentionMatters.updatedAt,
}
type MatterSummary = Pick<Matter, keyof typeof briefColumns>

const byKey = (userId: string, key: string) => and(eq(attentionMatters.userId, userId),
  or(eq(attentionMatters.matterKey, key), sql`${attentionMatters.evidence}->'keys' @> ${JSON.stringify([key])}::jsonb`))

/**
 * What the judgment reads about earlier matters: the one this notice's thread
 * already belongs to, and the person's other recent matters under short ids
 * (m1, m2…) for the `continues` question. `ids` maps a short id back.
 */
export async function judgmentContext(userId: string, key: string, now = new Date()): Promise<{ same: MatterContext | null; matters: MatterContext[]; ids: Map<string, string> }> {
  const columns = { matter: judgmentColumns, updatedAt: attentionMatters.updatedAt }
  const matched = db.$with('matched').as(db.select({ ...columns, isMatch: sql<boolean>`true`.as('isMatch') })
    .from(attentionMatters).where(byKey(userId, key)).limit(1))
  const matchedId = db.select({ id: matched.matter.id }).from(matched)
  const since = new Date(now.getTime() - MATTERS_DAYS * 86_400_000)
  // A missing match yields a null ID. IS DISTINCT FROM keeps all recent candidates in that case.
  const recent = db.select({ ...columns, isMatch: sql<boolean>`false`.as('isMatch') }).from(attentionMatters)
    .where(and(eq(attentionMatters.userId, userId), gte(attentionMatters.updatedAt, since),
      sql`${attentionMatters.id} is distinct from ${matchedId}`))
    .orderBy(desc(attentionMatters.updatedAt)).limit(MATTERS_FOR_JUDGMENT)
  const candidates = db.select().from(matched).unionAll(recent).as('candidates')
  const rows = await db.with(matched).select({ matter: candidates.matter, isMatch: candidates.isMatch }).from(candidates)
    .orderBy(desc(candidates.isMatch), desc(candidates.updatedAt))
  const same = rows[0]?.isMatch ? rows[0].matter : null
  const ids = new Map<string, string>()
  const matters = rows.slice(same ? 1 : 0).map(({ matter }, index) => {
    const id = `m${index + 1}`
    ids.set(id, matter.id)
    return { ...matter, id }
  })
  return { same, matters, ids }
}

/**
 * Records a notice on its matter: the thread's own matter, else the earlier
 * matter the judgment linked, else a new one when the Decisions API said
 * `handOver`. The matter takes the level the API gave this notice.
 * The caller's transaction also owns the suggestion's dedupe row.
 * Returns whether a matter now waits to go over.
 */
export async function recordNotice(notification: ExternalNotification, suggestionId: string, score: Score, continuesId: string | null, tx: Tx): Promise<boolean> {
  const { userId, matterKey } = notification
  await lock(tx, userId)
  const same = byKey(userId, matterKey)
  // Keep the switch and the chosen matter in one snapshot under the person's lock.
  // The singleton owner retains the enabled default even when no matter matches.
  const [context] = await tx.select({ enabled: attentionSettings.enabled, target: attentionMatters })
    .from(sql`(values (${userId}::text)) as notice_owner("userId")`)
    .leftJoin(attentionSettings, sql`${attentionSettings.userId} = notice_owner."userId"`)
    .leftJoin(attentionMatters, and(sql`coalesce(${attentionSettings.enabled}, true)`,
      or(same, continuesId ? and(eq(attentionMatters.id, continuesId), eq(attentionMatters.userId, userId)) : undefined)))
    .orderBy(desc(sql`coalesce(${same}, false)`)).limit(1)
  if (context?.enabled === false) return false
  const target = context?.target
  const now = new Date()
  if (!target) {
    if (!score.handOver) return false
    await tx.insert(attentionMatters).values({
      id: randomUUID(), userId, matterKey, source: notification.source, suggestionId, title: notification.title, url: notification.url,
      level: score.level, assessment: { ...score.assessment }, evidence: { ...mergeEvidence(null, notice(notification), matterKey) }, state: 'waiting',
    }).onConflictDoNothing()
    return true
  }
  const next = stateAfterNotice(target, score.handOver)
  await tx.update(attentionMatters).set({
    suggestionId, url: notification.url ?? target.url, level: score.level,
    // A judgment without an assessment keeps the earlier one.
    ...(score.assessment ? { assessment: { ...score.assessment } } : {}),
    evidence: { ...mergeEvidence(target.evidence as unknown as ItemEvidence, notice(notification), matterKey) },
    ...(next ? { state: next, recheck: false, runAt: null } : {}),
    updatedAt: now,
  }).where(eq(attentionMatters.id, target.id))
  return next === 'waiting' || target.state === 'waiting'
}

async function spends(tx: Pick<typeof db, 'select'>, userId: string, kind: BudgetKind, now: Date): Promise<Date[]> {
  const rows = await tx.select({ at: attentionLog.createdAt }).from(attentionLog)
    .where(and(eq(attentionLog.userId, userId), eq(attentionLog.action, kind), eq(attentionLog.spends, true), gte(attentionLog.createdAt, new Date(now.getTime() - BUDGET_WINDOW_MS))))
  return rows.map(row => row.at)
}

function view(state: ReturnType<typeof budgetState>): BudgetView {
  return state.open ? { open: true, remaining: state.remaining } : { open: false, nextAt: state.nextAt.toISOString() }
}

/** Both budgets as they stand, for the Coordinator and the settings API. */
export async function attentionBudgets(userId: string, now = new Date()) {
  return {
    enabled: await attentionEnabled(userId),
    handoff: view(budgetState('handoff', await spends(db, userId, 'handoff', now), now)),
    notify: view(budgetState('notify', await spends(db, userId, 'notify', now), now)),
  }
}

function log(tx: Tx, matter: Pick<Matter, 'id' | 'userId'>, action: (typeof attentionLog.$inferInsert)['action'], spendsBudget: boolean, extra: { reason?: string | null; runAt?: Date | null } = {}) {
  return tx.insert(attentionLog).values({ id: randomUUID(), userId: matter.userId, matterId: matter.id, action, spends: spendsBudget, reason: extra.reason ?? null, runAt: extra.runAt ?? null })
}

async function lastDecision(tx: Tx, matterId: string): Promise<HandoffPayload['previous']> {
  const [row] = await tx.select({ action: attentionLog.action, reason: attentionLog.reason }).from(attentionLog)
    .where(and(eq(attentionLog.matterId, matterId), inArray(attentionLog.action, ['notify', 'quiet', 'snooze', 'handled']))).orderBy(desc(attentionLog.createdAt)).limit(1)
  if (!row) return null
  const state: AttentionMatterState = row.action === 'notify' ? 'notified' : row.action === 'snooze' ? 'snoozed' : row.action === 'handled' ? 'handled' : 'quiet'
  return { state, reason: row.reason }
}

type Answers = ReadonlyMap<string, Exclude<DecisionAnswer, { type: 'refusal' }>>
/** One Decisions API call for the person, billed to their execution workspace. Null when it gives no answer. */
export type AttentionDecide = (userId: string, purpose: string, input: string, questions: DecisionQuestion[]) => Promise<Answers | null>
export const decisionsCall: AttentionDecide = async (userId, purpose, input, questions) => {
  const [{ decide }, { hostedBillingScope }, { executionWorkspace }] = await Promise.all([import('@/lib/coordinator/decide'), import('@/lib/abuse/context'), import('@/lib/execution-settings')])
  try { return await hostedBillingScope.run({ workspaceId: await executionWorkspace(userId, null), ownerId: userId }, () => decide(purpose, input, questions)) } catch (error) {
    console.warn('[attention] decisions call failed', { purpose, ...safeErrorSummary(error) })
    return null
  }
}

function brief(matter: MatterSummary, now: Date): MatterBrief {
  return { id: matter.id, title: matter.title, level: matter.level, reason: matter.reason, personAsked: matter.personAsked, recheck: matter.recheck, minutesWaiting: Math.max(0, Math.round((now.getTime() - matter.updatedAt.getTime()) / 60_000)) }
}

async function notifyHistory(executor: Pick<typeof db, 'select'>, userId: string, now: Date): Promise<NotifyHistory> {
  const told = (await spends(executor, userId, 'notify', now)).sort((a, b) => b.getTime() - a.getTime())
  return { today: told.length, minutesSinceLast: told.length ? Math.round((now.getTime() - told[0].getTime()) / 60_000) : null }
}

/** The Decisions API's settlement for matters the Coordinator left undecided; no answer snoozes it to be asked again. */
async function settlements(userId: string, matters: readonly (MatterSummary & Pick<Matter, 'userId'>)[], now: Date, call: AttentionDecide) {
  const notified = await notifyHistory(db, userId, now)
  return Promise.all(matters.map(async matter => {
    const answers = await call(userId, 'attention-settle', settleInput(brief(matter, now), notified, now), settleQuestions())
    const settled = answers && readSettle(answers, now)
    return { matter, settled: settled ?? { state: 'snoozed' as const, runAt: new Date(now.getTime() + UNDECIDED_RETRY_MS) }, reason: settled ? 'no decision recorded' : 'decision unavailable' }
  }))
}

async function applySettlements(tx: Tx, items: ReadonlyArray<Awaited<ReturnType<typeof settlements>>[number]>, now: Date) {
  if (!items.length) return
  const quietItems = items.filter(item => item.settled.state === 'quiet')
  const snoozedItems = items.filter((item): item is typeof item & { settled: { state: 'snoozed'; runAt: Date } } => item.settled.state !== 'quiet')
  const logRows: Array<typeof attentionLog.$inferInsert> = []
  if (quietItems.length) {
    const updated = await tx.update(attentionMatters)
      .set({
        state: 'quiet',
        reason: quietItems.length === 1
          ? quietItems[0].reason
          : sql`case ${sql.join(quietItems.map(item => sql`when ${attentionMatters.id} = ${item.matter.id}::uuid then ${item.reason}`), sql` `)} else ${attentionMatters.reason} end`,
        updatedAt: now,
      })
      .where(and(inArray(attentionMatters.id, quietItems.map(item => item.matter.id)), eq(attentionMatters.state, 'handed')))
      .returning({ id: attentionMatters.id })
    const updatedIds = new Set(updated.map(row => row.id))
    for (const item of quietItems) {
      if (updatedIds.has(item.matter.id)) {
        logRows.push({ id: randomUUID(), userId: item.matter.userId, matterId: item.matter.id, action: 'quiet', spends: false, reason: item.reason, runAt: null })
      }
    }
  }
  if (snoozedItems.length) {
    const updated = await tx.update(attentionMatters)
      .set({
        state: 'snoozed',
        reason: snoozedItems.length === 1
          ? snoozedItems[0].reason
          : sql`case ${sql.join(snoozedItems.map(item => sql`when ${attentionMatters.id} = ${item.matter.id}::uuid then ${item.reason}`), sql` `)} else ${attentionMatters.reason} end`,
        runAt: snoozedItems.length === 1
          ? snoozedItems[0].settled.runAt
          : sql`case ${sql.join(snoozedItems.map(item => sql`when ${attentionMatters.id} = ${item.matter.id}::uuid then ${item.settled.runAt.toISOString()}::timestamptz`), sql` `)} else ${attentionMatters.runAt} end`,
        updatedAt: now,
      })
      .where(and(inArray(attentionMatters.id, snoozedItems.map(item => item.matter.id)), eq(attentionMatters.state, 'handed')))
      .returning({ id: attentionMatters.id })
    const updatedIds = new Set(updated.map(row => row.id))
    for (const item of snoozedItems) {
      if (updatedIds.has(item.matter.id)) {
        logRows.push({ id: randomUUID(), userId: item.matter.userId, matterId: item.matter.id, action: 'snooze', spends: false, reason: item.reason, runAt: item.settled.runAt })
      }
    }
  }
  if (logRows.length) await tx.insert(attentionLog).values(logRows)
}

/**
 * Hands the next waiting matter to the Coordinator, one at a time. Snoozes
 * that are due come back as rechecks; a matter long in the Coordinator's hands
 * without a decision is settled by the Decisions API; then the Decisions API
 * picks which waiting matter, if any, goes over now (it reads how many were
 * handed and told today). No answer hands nothing; the next wake asks again.
 * Only the runaway handoff cap stays in code. Model calls run outside the
 * transactions. Returns whether a matter went over; the caller wakes the Coordinator.
 */
export async function releaseAttention(userId: string, now = new Date(), call: AttentionDecide = decisionsCall): Promise<boolean> {
  if (!await attentionEnabled(userId)) return false
  // Only once the Coordinator read it: a handoff still in the inbox waits for the next turn.
  const delivered = sql`exists (select 1 from ${coordinatorEvents} where ${coordinatorEvents.userId} = ${userId} and ${coordinatorEvents.dedupeKey} = 'matter_handoff:' || ${attentionMatters.id} || ':' || ${attentionMatters.handoffs} and ${coordinatorEvents.deliveredAt} is not null)`
  const stale = await db.select({ ...briefColumns, userId: attentionMatters.userId }).from(attentionMatters)
    .where(and(eq(attentionMatters.userId, userId), eq(attentionMatters.state, 'handed'), lte(attentionMatters.handedAt, new Date(now.getTime() - HANDED_STALE_MS)), delivered))
  const settled = stale.length ? await settlements(userId, stale, now, call) : []
  const inHand = alias(attentionMatters, 'in_hand')
  const eligible = and(
    eq(attentionMatters.userId, userId), eq(attentionMatters.state, 'waiting'),
    notExists(db.select({ id: inHand.id }).from(inHand).where(and(eq(inHand.userId, userId), eq(inHand.state, 'handed')))),
    sql`not exists (select 1 from suggestions s where s.id = ${attentionMatters.suggestionId}
      and (s."rejectedAt" is not null or exists (select 1 from inbox_snoozes z
        where z."userId" = ${userId} and z."itemType" = 'suggestion' and z."itemId" = s.id)))`,
  )
  const waiting = await db.transaction(async tx => {
    await lock(tx, userId)
    await applySettlements(tx, settled, now)
    await tx.update(attentionMatters).set({ state: 'waiting', recheck: true, runAt: null, updatedAt: now })
      .where(and(eq(attentionMatters.userId, userId), eq(attentionMatters.state, 'snoozed'), lte(attentionMatters.runAt, now)))
    return tx.select(briefColumns).from(attentionMatters).where(eligible).orderBy(attentionMatters.updatedAt).limit(20)
  })
  if (!waiting.length) return false
  const handed = await spends(db, userId, 'handoff', now)
  if (!budgetState('handoff', handed, now).open) return false
  const briefs = waiting.map(matter => brief(matter, now))
  const answers = await call(userId, 'attention-next', nextHandoffInput(briefs, handed.length, await notifyHistory(db, userId, now), now), nextHandoffQuestions(briefs))
  const pick = answers && readNextHandoff(answers, briefs)
  if (!pick || pick === 'none') return false
  // Matters from connected apps enter the person's Coordinator chat: its bot row is resolved here, before the transaction.
  // App connections belong to the account and a matter names no workspace, so it is the personal workspace's Coordinator.
  const { botId } = await (await import('@/lib/coordinator/coordinator-bot')).coordinatorBot(userId, null)
  return db.transaction(async tx => {
    await lock(tx, userId)
    if (!await attentionEnabled(userId, tx)) return false
    const [matter] = await tx.select().from(attentionMatters).where(and(eq(attentionMatters.id, pick), eligible)).limit(1)
    if (!matter || !budgetState('handoff', await spends(tx, userId, 'handoff', now), now).open) return false
    const evidence = matter.evidence as unknown as ItemEvidence
    const payload: HandoffPayload = {
      matterId: matter.id, level: matter.level, title: matter.title, url: matter.url,
      assessment: 'cost' in matter.assessment ? matter.assessment as unknown as HandoffPayload['assessment'] : null,
      evidence,
      minutesAgo: Math.max(0, Math.round((now.getTime() - new Date(evidence.latest.occurredAt).getTime()) / 60_000)),
      recheck: matter.recheck, personAsked: matter.personAsked,
      previous: matter.handoffs ? await lastDecision(tx, matter.id) : null,
      notified: await notifyHistory(tx, userId, now),
    }
    await tx.insert(coordinatorEvents).values({
      id: randomUUID(), userId, botId, kind: 'matter_handoff',
      dedupeKey: `matter_handoff:${matter.id}:${matter.handoffs + 1}`, issueId: null, runId: null,
      payload: { ...payload }, tier: 'attention',
    }).onConflictDoNothing()
    await tx.update(attentionMatters).set({ state: 'handed', handedAt: now, handoffs: matter.handoffs + 1, recheck: false, updatedAt: now }).where(eq(attentionMatters.id, matter.id))
    await log(tx, matter, matter.recheck ? 'recheck' : 'handoff', !matter.recheck)
    return true
  })
}

type AttentionDecision =
  | { matterId: string; decision: 'notify'; reason?: string }
  | { matterId: string; decision: 'quiet'; reason: string }
  | { matterId: string; decision: 'snooze'; reason: string; runAt: Date; personAsked?: boolean }
  | { matterId: string; decision: 'handled'; reason?: string }

type DecisionResult = { ok: true; state: AttentionMatterState } | { error: string; nextAt?: string }

/**
 * Records the Coordinator's decision on one matter. Before `notify`, the
 * Decisions API decides whether the person is interrupted now, reading how
 * often they were told today; a no fails with the time to look again (then
 * snooze until then). No answer leaves the Coordinator's own call standing,
 * logged as a fallback. A reminder the person asked for is not asked about.
 * Only the runaway notify cap stays in code.
 */
export async function recordDecision(userId: string, input: AttentionDecision, now = new Date(), call: AttentionDecide = decisionsCall): Promise<DecisionResult> {
  let declined: Date | null = null
  if (input.decision === 'notify') {
    const [matter] = await db.select(briefColumns).from(attentionMatters).where(and(eq(attentionMatters.id, input.matterId), eq(attentionMatters.userId, userId))).limit(1)
    if (matter?.state === 'handed' && !matter.personAsked) {
      const answers = await call(userId, 'attention-interrupt', interruptInput(brief(matter, now), await notifyHistory(db, userId, now), now), interruptQuestions())
      const verdict = answers && readInterrupt(answers, now)
      if (!verdict) console.warn('Attention interrupt fallback: the Coordinator\'s notify stands without a Decisions answer', { matterId: matter.id })
      else if (!verdict.interrupt) declined = verdict.retryAt
    }
  }
  const result = await db.transaction(async (tx): Promise<DecisionResult> => {
    await lock(tx, userId)
    const [matter] = await tx.select({ id: attentionMatters.id, userId: attentionMatters.userId, state: attentionMatters.state,
      personAsked: attentionMatters.personAsked, level: attentionMatters.level }).from(attentionMatters).where(and(eq(attentionMatters.id, input.matterId), eq(attentionMatters.userId, userId))).limit(1)
    if (!matter) return { error: 'matterNotFound' }
    const reason = input.reason?.trim() || null
    switch (input.decision) {
      case 'notify': {
        if (matter.state !== 'handed') return { error: 'matterNotInHand' }
        if (declined && !matter.personAsked) return { error: 'notifyDeclined', nextAt: declined.toISOString() }
        if (!matter.personAsked) {
          const budget = budgetState('notify', await spends(tx, userId, 'notify', now), now, matter.level)
          if (!budget.open) return { error: 'notificationBudgetClosed', nextAt: budget.nextAt.toISOString() }
        }
        await tx.update(attentionMatters).set({ state: 'notified', reason, personAsked: false, updatedAt: now }).where(eq(attentionMatters.id, matter.id))
        await log(tx, matter, 'notify', !matter.personAsked, { reason })
        return { ok: true, state: 'notified' }
      }
      case 'quiet':
        if (matter.state !== 'handed') return { error: 'matterNotInHand' }
        await tx.update(attentionMatters).set({ state: 'quiet', reason, updatedAt: now }).where(eq(attentionMatters.id, matter.id))
        await log(tx, matter, 'quiet', false, { reason })
        return { ok: true, state: 'quiet' }
      case 'snooze':
        if (input.runAt.getTime() <= now.getTime()) return { error: 'runAtNotInFuture' }
        await tx.update(attentionMatters).set({ state: 'snoozed', reason, runAt: input.runAt, personAsked: input.personAsked ?? matter.personAsked, updatedAt: now }).where(eq(attentionMatters.id, matter.id))
        await log(tx, matter, 'snooze', false, { reason, runAt: input.runAt })
        return { ok: true, state: 'snoozed' }
      case 'handled':
        await tx.update(attentionMatters).set({ state: 'handled', reason, runAt: null, personAsked: false, updatedAt: now }).where(eq(attentionMatters.id, matter.id))
        await log(tx, matter, 'handled', false, { reason })
        return { ok: true, state: 'handled' }
    }
  })
  // The next waiting matter can go over now; the running turn takes it in its next round.
  if ('ok' in result) await releaseAttention(userId, now, call)
  return result
}
