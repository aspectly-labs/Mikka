import 'server-only'
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { causeFields, CodedError } from '@mikka/protocol/coded-error'
import { scoreNotification } from '@/lib/attention/score'
import { decisionsCall, judgmentContext, recordNotice } from '@/lib/attention/store'
import { briefingEvent } from '@/lib/coordinator-events'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { db } from '@/lib/db'
import { extractFacts } from '@/lib/profile/extract'
import { briefings, suggestions, userPreferences, users, userTimeZones } from '@/lib/db/schema'
import { displayTitle, type ActionTitleInput } from './action-title'
import { writeActionTitles } from './action-title-server'
import { briefingContent, briefingSchedule, safeTimeZone } from './briefing'
import type { ExternalNotification } from './notification'

/** How far back the list reaches; older suggestions drop off. */
const LIST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const LIST_LIMIT = 100
const BRIEFING_WINDOW_MS = 24 * 60 * 60 * 1000

// Honor historical opt-outs on connect and before scoring, storage or fact extraction.
// GitHub and Linear have independent connections and always pass this filter.
const composioSources = new Set(['gmail', 'googlecalendar', 'notion', 'slack'])

export async function keepEnabledSources<T extends { userId: string; source: string }>(items: readonly T[]): Promise<T[]> {
  const people = new Set<string>()
  for (const { userId, source } of items) if (composioSources.has(source)) people.add(userId)
  if (!people.size) return [...items]
  const rows = await db.select({ userId: userPreferences.userId, sources: userPreferences.suggestionSources })
    .from(userPreferences).where(inArray(userPreferences.userId, [...people]))
  const settings = new Map(rows.map(row => [row.userId, row.sources]))
  return items.filter(({ userId, source }) => !composioSources.has(source) || settings.get(userId)?.[source] !== false)
}

/**
 * Skips stored notifications before any model call and rates each new
 * notification with the attention model (R-20). Every level the
 * Decisions API gives but low shows in 建议; what it says to hand over goes on
 * its matter, which the person's Coordinator is handed (lib/attention/store.ts).
 * Each stored item is then
 * read once for facts about the person (lib/profile). `route: false` does not
 * hand anything over, for what was already there when an app was connected.
 * Notifications from a Composio app the person turned off as a source are dropped first.
 */
export async function ingestNotifications(incoming: readonly ExternalNotification[], { route = true } = {}) {
  const notifications = await keepEnabledSources(incoming)
  if (!notifications.length) return
  // Match stored positions only. Duplicate new items still compete at the unique insert.
  const { rows: matches } = await db.execute<{ idx: number }>(sql`
    SELECT (n.ord - 1)::int AS idx
    FROM unnest(
      ${sql.param(notifications.map(n => n.userId))}::text[],
      ${sql.param(notifications.map(n => n.source))}::text[],
      ${sql.param(notifications.map(n => n.externalId))}::text[]
    ) WITH ORDINALITY AS n("userId", source, "externalId", ord)
    JOIN ${suggestions} USING ("userId", source, "externalId")
  `)
  const seen = new Set(matches.map(row => row.idx))

  // A webhook can span recipients. Admission and billing reads are cached by workspace.
  const { decisionBatchCache } = await import('@/lib/abuse/context')
  return decisionBatchCache.run(new Map(), async () => {
  const woken = new Set<string>()
  const actionItems = new Map<string, ActionTitleInput[]>()
  let unresolved = false
  await Promise.all(notifications.map(async (notification, index) => {
    if (seen.has(index)) return
    const now = new Date()
    const { same, matters, ids } = await judgmentContext(notification.userId, notification.matterKey, now)
    const score = await scoreNotification(notification, matters, same, now)
    // Missing evidence is unresolved work, not a negative decision. Finish the
    // other recipients before keeping this delivery retryable.
    if (!score) { unresolved = true; return }
    const continuesId = score.continues ? ids.get(score.continues) ?? null : null
    const level = score.level
    const id = randomUUID()
    // A suggestion is the person's Coordinator's: its bot row is stored now, so sending it later resolves nothing.
    // Notifications come from the account's app connections and name no workspace: the personal workspace's Coordinator.
    const { botId } = await (await import('@/lib/coordinator/coordinator-bot')).coordinatorBot(notification.userId, null)
    const insert = (executor: Pick<typeof db, 'insert'>) => executor.insert(suggestions).values({
      id, userId: notification.userId, botId, source: notification.source, externalId: notification.externalId, matterKey: notification.matterKey,
      action: notification.action, title: notification.title, url: notification.url, actor: notification.actor,
      shown: level !== 'low', decidedBy: score.decidedBy, level, required: notification.required,
      occurredAt: notification.occurredAt,
    }).onConflictDoNothing().returning({ id: suggestions.id })
    // The dedupe row and its attention handoff share one commit. Bootstrap
    // reads with route:false still need only their original single INSERT.
    let needsWake = false
    const [stored] = route ? await db.transaction(async tx => {
      const rows = await insert(tx)
      if (rows[0]) needsWake = await recordNotice(notification, id, score, continuesId, tx)
      return rows
    }) : await insert(db)
    if (!stored) return
    if (level !== 'low') actionItems.set(notification.userId, [...actionItems.get(notification.userId) ?? [], { id, source: notification.source, action: notification.action, title: notification.title, actor: notification.actor, excerpt: notification.excerpt }])
    if (needsWake) woken.add(notification.userId)
    // R-73: what the item says about the person, low ones included (receipts are usually low).
    await extractFacts(notification, id)
  }))
  // One batched call per person writes the shown items as actions (R-45).
  await Promise.all([...actionItems].map(([userId, items]) => writeActionTitles(userId, items)))
  // The Coordinator's wake hands the next waiting matter over, one at a time.
  // Loaded here so the webhook routes that import this module do not pull in the Coordinator workflow.
  if (woken.size) {
    const { wakeCoordinator } = await import('@/lib/coordinator/wake')
    for (const userId of woken) await wakeCoordinator(userId)
  }
  // Stored recipients still dedupe before another decision call on redelivery.
  if (unresolved) throw new CodedError('suggestion_decision_unavailable')
  })
}

const visible = (userId: string) => and(
  eq(suggestions.userId, userId), eq(suggestions.shown, true), isNull(suggestions.dismissedAt),
  sql`not exists (select 1 from inbox_snoozes z where z."userId"=${userId} and z."itemType"='suggestion' and z."itemId"=${suggestions.id})`,
)

/** What the person sees: shown, not dismissed, from the last week, newest first. */
export async function listSuggestions(userId: string) {
  const { id, source, action, title, actionTitle, actor, url, required, occurredAt } = suggestions
  return db.select({ id, source, action, title, actionTitle, actor, url, required, occurredAt }).from(suggestions)
    .where(and(visible(userId), gte(suggestions.createdAt, new Date(Date.now() - LIST_WINDOW_MS))))
    .orderBy(desc(occurredAt)).limit(LIST_LIMIT)
}

/** Atomically claim a visible suggestion for sending inside the caller's transaction. */
export async function claimSuggestion(userId: string, id: string, executor: Pick<typeof db, 'update'>) {
  const [row] = await executor.update(suggestions).set({ dismissedAt: new Date() })
    .where(and(eq(suggestions.id, id), eq(suggestions.userId, userId), eq(suggestions.shown, true), isNull(suggestions.dismissedAt)))
    .returning()
  return row ?? null
}

/** Read only an owned, shown suggestion, including one already dismissed. */
export async function readClaimedSuggestion(userId: string, id: string, executor: Pick<typeof db, 'select'>) {
  const [row] = await executor.select().from(suggestions).where(and(eq(suggestions.id, id), eq(suggestions.userId, userId), eq(suggestions.shown, true))).limit(1)
  return row ?? null
}

type Schedule = NonNullable<ReturnType<typeof briefingSchedule>>
type Recipient = { userId: string; name: string; schedule: Schedule }

// Check before judging and again on conflict in case a concurrent writer won.
const replaceFirst = (dueAt: Date | SQL) => and(eq(briefings.kind, 'first'), lt(briefings.createdAt, dueAt))
const sameDay = (date: string | SQL) => and(eq(briefings.userId, users.id), eq(briefings.localDate, date))
// Missing preferences default to on. An app connection has no cutoff and replaces today's row.
const eligible = (dueAt?: Date | SQL) => and(
  sql`coalesce(${userPreferences.dailySuggestions} and ${userPreferences.memoryEnabled}, true)`,
  dueAt && or(isNull(briefings.userId), replaceFirst(dueAt)),
)

async function dueRecipients(zones: string[], now: Date, limit: number): Promise<Recipient[]> {
  const due = zones.flatMap(zone => {
    const schedule = briefingSchedule('daily', zone, now)
    return schedule?.kind === 'daily' ? [{ zone, schedule }] : []
  })
  if (!due.length) return []
  // Join on the stored zone even when the clock fell back to UTC. Preserve zone order at the limit.
  const rows = await db.select({ userId: users.id, name: users.name, index: sql<number>`(d.ord - 1)::int` })
    .from(sql`unnest(
      ${sql.param(due.map(d => d.zone))}::text[],
      ${sql.param(due.map(d => d.schedule.localDate))}::text[],
      ${sql.param(due.map(d => d.schedule.dueAt))}::timestamptz[]
    ) WITH ORDINALITY AS d(zone, local_date, due_at, ord)`)
    .innerJoin(userTimeZones, eq(userTimeZones.timeZone, sql`d.zone`))
    .innerJoin(users, eq(users.id, userTimeZones.userId))
    .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
    .leftJoin(briefings, sameDay(sql`d.local_date`))
    .where(eligible(sql`d.due_at`))
    .orderBy(sql`d.ord`).limit(limit)
  return rows.map(({ index, ...row }) => ({ ...row, schedule: due[index].schedule }))
}

async function writeBriefing({ userId, name, schedule }: Recipient): Promise<'skipped' | 'empty' | 'written'> {
  const { now, timeZone, localDate, kind } = schedule
  const { id, source, action, required, level, occurredAt, title, actionTitle } = suggestions
  const recent = await db.select({ id, source, action, required, level, occurredAt, title, actionTitle }).from(suggestions)
    .where(and(visible(userId), gte(suggestions.createdAt, new Date(now.getTime() - BRIEFING_WINDOW_MS))))
  const content = await briefingContent(recent, (input, questions) => decisionsCall(userId, 'briefing-highlights', input, questions))
  // Resolving a personal Bot may acquire another connection. Do it before BEGIN.
  const bot = content.total ? await (await import('@/lib/coordinator/coordinator-bot')).coordinatorBot(userId, null) : null
  const fields = { kind, timeZone, ...content }
  const createdAt = kind === 'daily' ? now : undefined
  // A failed event must leave the day eligible for the next cron or refresh.
  return db.transaction(async tx => {
    const [row] = await tx.insert(briefings).values({ userId, localDate, ...fields, createdAt })
      .onConflictDoUpdate({
        target: [briefings.userId, briefings.localDate],
        set: { ...fields, createdAt: createdAt ?? new Date() },
        setWhere: schedule.kind === 'daily' ? replaceFirst(schedule.dueAt) : undefined,
      }).returning()
    if (!row) return 'skipped'
    if (!bot) return 'empty'
    const items = await briefingHighlights(tx, userId, row.highlights)
    await recordCoordinatorEvent(tx, briefingEvent(row, items, name.trim() || null, bot.botId))
    return 'written'
  })
}

/** An app connection delivers immediately. Explicit refresh follows the daily schedule. */
export async function todaysBriefing(userId: string, timeZone: string | null, kind: 'daily' | 'first' = 'daily') {
  const schedule = briefingSchedule(kind, timeZone, new Date())
  if (!schedule) return
  const [person] = await db.select({ name: users.name }).from(users)
    .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
    .leftJoin(briefings, sameDay(schedule.localDate))
    .where(and(eq(users.id, userId), eligible(schedule.kind === 'daily' ? schedule.dueAt : undefined)))
  if (person) await writeBriefing({ userId, name: person.name, schedule })
}

/**
 * Remembers the person's time zone for the briefings cron. An invalid name is
 * ignored. With `replace: false` it only fills a gap, so an IP-derived guess
 * never overrides the zone the person's browser reported. A zone the person
 * picked in Settings (source 'manual') is never replaced; a report then only
 * updates detectedTimeZone, which 自动 switches back to.
 */
export async function recordTimeZone(userId: string, timeZoneName: string | null, { replace = true } = {}) {
  if (safeTimeZone(timeZoneName) !== timeZoneName) return false
  const now = new Date()
  const insert = db.insert(userTimeZones).values({ userId, timeZone: timeZoneName, source: 'auto', detectedTimeZone: timeZoneName, updatedAt: now })
  const manual = eq(userTimeZones.source, 'manual')
  await (replace
    ? insert.onConflictDoUpdate({
      target: userTimeZones.userId,
      set: { timeZone: sql`case when ${manual} then ${userTimeZones.timeZone} else excluded."timeZone" end`, detectedTimeZone: timeZoneName, updatedAt: now },
      setWhere: or(sql`${userTimeZones.detectedTimeZone} is distinct from ${timeZoneName}`, and(ne(userTimeZones.source, 'manual'), ne(userTimeZones.timeZone, timeZoneName))),
    })
    // An IP guess still fills a manual row's missing detected zone, so 自动 has something to go back to.
    : insert.onConflictDoUpdate({ target: userTimeZones.userId, set: { detectedTimeZone: timeZoneName }, setWhere: and(manual, isNull(userTimeZones.detectedTimeZone)) }))
  return true
}

/** How many briefings the cron writes at once. */
const BRIEFING_CONCURRENCY = 8

/**
 * Writes the daily briefing for everyone whose local time is past 08:00 and
 * who has none for today yet. Running every 15 minutes, a person's briefing
 * lands within 15 minutes of 08:00; a missed or cut-short run is caught up by
 * the next one the same local day. Safe to run concurrently: the
 * (userId, localDate) key keeps it to one per day. `pushed` counts briefings
 * queued for delivery by the Coordinator event writer.
 */
export async function writeDueBriefings({ now = new Date(), limit = 500, deadline = Infinity }: { now?: Date; limit?: number; deadline?: number } = {}) {
  const zones = (await db.selectDistinct({ timeZone: userTimeZones.timeZone }).from(userTimeZones)).map(row => row.timeZone)
  const people = await dueRecipients(zones, now, limit + 1)
  const result = { zones: zones.length, due: Math.min(people.length, limit), written: 0, empty: 0, skipped: 0, failed: 0, deferred: Math.max(0, people.length - limit) }
  const batch = people.slice(0, limit)
  for (let index = 0; index < batch.length; index += BRIEFING_CONCURRENCY) {
    if (Date.now() > deadline) { result.deferred += batch.length - index; break }
    await Promise.all(batch.slice(index, index + BRIEFING_CONCURRENCY).map(async person => {
      try {
        const status = await writeBriefing(person)
        result[status]++
      } catch (error) {
        result.failed++
        console.error('Daily briefing failed', { causes: causeFields(error) })
      }
    }))
  }
  return { ...result, pushed: result.written }
}

// A dismissal, snooze or new action title may have landed while the model was choosing.
async function briefingHighlights(tx: Pick<typeof db, 'select'>, userId: string, ids: string[]) {
  if (!ids.length) return []
  const { id, source, action, title, actionTitle, actor, url, required } = suggestions
  const rows = await tx.select({ suggestionId: id, source, action, title, actionTitle, actor, url, required })
    .from(suggestions).where(and(visible(userId), inArray(id, ids)))
  return rows.sort((a, b) => ids.indexOf(a.suggestionId) - ids.indexOf(b.suggestionId))
    .map(({ actionTitle, ...item }) => ({ ...item, title: displayTitle({ actionTitle, title: item.title }) }))
}
