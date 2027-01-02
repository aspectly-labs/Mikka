import { pgTable, text, uuid, jsonb, integer, real, date, timestamp, primaryKey, index, unique, boolean, check, foreignKey } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { RunFailure } from '@mikka/protocol/run-failure'
import type { AttentionLevel } from '@/lib/attention/judgment'
import type { UserFactKind, UserFactState, MemorySourceKind, MemoryReviewStatus, MemoryScopeKind } from '@/lib/profile/kinds'
import { bots, issues } from './core.ts'
import { agentRuns, devices } from './execution.ts'

/**
 * Something a person's Coordinator should hear about: a message from the
 * person, a run that ended, or an issue that moved to done. Written where it
 * happens; the Coordinator reads the undelivered rows and marks them.
 * `dedupeKey` keeps a repeated write to one row.
 */
/**
 * `action_decided` followed a person approving or declining a pending action; nothing writes it since ADR 2026-11-27-1615, and old events still render.
 * `run_report`, `run_question` and `run_blocked` come from the agent inside a
 * run, through the worker tools of the MCP server (lib/mcp/worker.ts).
 * `artifact_submitted` comes from `submit_artifact`, from a run or an OAuth agent.
 */
/**
 * `matter_handoff` carries hidden evidence from connected apps
 * (lib/attention): the person has not seen it, and the Coordinator alone
 * decides whether to tell them.
 * `issue_assigned` wakes a Bot a task was assigned to, and `issue_activity` one
 * whose task got a comment or that was @-mentioned (as Capy wakes a Captain on task activity);
 * the Bot decides whether to start work on it.
 */
export const COORDINATOR_EVENT_KINDS = ['user_message', 'run_finished', 'issue_done', 'issue_status_changed', 'run_report', 'run_question', 'run_blocked', 'run_retried', 'action_decided', 'artifact_submitted', 'daily_briefing', 'matter_handoff', 'run_dispatch_failed', 'run_redispatched', 'run_credential_switched', 'run_quota_paused', 'issue_assigned', 'issue_activity', 'thread_system_event'] as const

export type CoordinatorEventKind = (typeof COORDINATOR_EVENT_KINDS)[number]

/**
 * How much an event matters: `attention` needs the person, `result` is worth
 * a short note, `background` waits for the next turn without waking one.
 */
export const COORDINATOR_EVENT_TIERS = ['attention', 'result', 'background'] as const

export type CoordinatorEventTier = (typeof COORDINATOR_EVENT_TIERS)[number]

export const coordinatorEvents = pgTable('coordinator_events', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** The bot whose chat this is for, the Coordinator's bot row included; null only on rows from before it had one (lib/coordinator/coordinator-bot.ts moves them). */
  botId: uuid('botId').references(() => bots.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<CoordinatorEventKind>().notNull(),
  dedupeKey: text('dedupeKey').notNull().unique('coordinator_events_dedupe_key'),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'cascade' }),
  runId: uuid('runId').references(() => agentRuns.id, { onDelete: 'cascade' }),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  /** Null until triaged; an untriaged event wakes the Coordinator. */
  tier: text('tier').$type<CoordinatorEventTier>(),
  /** Host scheduling metadata, separate from untrusted notification payload. */
  lastTriageAttemptAt: timestamp('lastTriageAttemptAt', { withTimezone: true }),
  /** Model response envelope bound to the event and winning attempt, not approval. */
  triageDecision: jsonb('triageDecision').$type<Record<string, unknown>>(),
  /** Bounded, durable wake delivery; the event itself remains the outbox. */
  wakeAttempts: integer('wakeAttempts').notNull().default(0),
  nextWakeAt: timestamp('nextWakeAt', { withTimezone: true }).notNull().defaultNow(),
  wakeLeaseUntil: timestamp('wakeLeaseUntil', { withTimezone: true }),
  wakeLastError: text('wakeLastError'),
  deliveredAt: timestamp('deliveredAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('coordinator_events_pending_idx').on(table.userId, table.deliveredAt, table.createdAt),
  index('coordinator_events_wake_due_idx').on(table.nextWakeAt, table.userId, table.botId)
    .where(sql`${table.deliveredAt} is null and ${table.wakeAttempts} < 8`),
])

/**
 * One person's Coordinator, or one of their bots (`botId`), which runs on the
 * same harness with its own conversation and memory. A turn holds the lease (`leaseHolder` until
 * `leaseUntil`) while it works, so two wakes never run the same conversation
 * at once. `summary` replaces every message at or before `summaryThrough`
 * when the history is sent to the model. `memory` is what the person asked it to remember, as Markdown lines; it
 * goes into every prompt.
 */
export const coordinatorSessions = pgTable('coordinator_sessions', {
  userId: text('userId').notNull(),
  /** The bot whose conversation this is, the Coordinator's bot row included; null only before its first access (lib/coordinator/coordinator-bot.ts). */
  botId: uuid('botId').references(() => bots.id, { onDelete: 'cascade' }),
  leaseHolder: text('leaseHolder'),
  leaseUntil: timestamp('leaseUntil', { withTimezone: true }),
  summary: text('summary'),
  summaryThrough: integer('summaryThrough').notNull().default(0),
  memory: text('memory').notNull().default(''),
  /** Why the last turn failed; cleared when a turn answers. */
  lastError: text('lastError'),
  lastFailure: jsonb('lastFailure').$type<RunFailure | null>(),
  lastErrorAt: timestamp('lastErrorAt', { withTimezone: true }),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('coordinator_sessions_chat_key').on(table.userId, table.botId).nullsNotDistinct()])

/** Historical rows retained for database compatibility; eve owns new session state. */
export const coordinatorStartupReceipts = pgTable('coordinator_startup_receipts', {
  userId: text('userId').notNull(), botId: uuid('botId').notNull(), holder: text('holder').notNull(),
  round: integer('round').notNull(), version: integer('version').notNull().default(1),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
  inbox: jsonb('inbox').$type<Record<string, unknown>>().notNull(),
}, table => [
  primaryKey({ columns: [table.userId, table.botId, table.holder, table.round] }),
  foreignKey({ columns: [table.userId, table.botId], foreignColumns: [coordinatorSessions.userId, coordinatorSessions.botId] }).onDelete('cascade'),
  check('coordinator_startup_receipts_round_check', sql`${table.round} = 0`),
  check('coordinator_startup_receipts_version_check', sql`${table.version} = 1`),
  check('coordinator_startup_receipts_settings_check', sql`jsonb_typeof(${table.settings}) = 'object'`),
  check('coordinator_startup_receipts_inbox_check', sql`jsonb_typeof(${table.inbox}) = 'object'`),
])

// --- Suggestions (MIK-41) ---------------------------------------------------
//
// External notifications from connected apps, rated by fixed rules or the
// decision model with the attention levels of lib/attention (R-20). Every
// level but `low` is `shown`; hidden rows stay so a repeat delivery is not
// judged again. The Coordinator never writes here.

/** The connected apps a suggestion can come from. */
export const SUGGESTION_SOURCES = ['gmail', 'slack', 'notion', 'github', 'linear'] as const

export type SuggestionSource = (typeof SUGGESTION_SOURCES)[number]

/** What the person would do with it: answer, review a PR, take on an assigned issue, or read. */
export const SUGGESTION_ACTIONS = ['reply', 'review', 'handle', 'read'] as const

export type SuggestionAction = (typeof SUGGESTION_ACTIONS)[number]

/** Who decided: a fixed rule, the decision model, or the fallback when the model did not answer. */
export type SuggestionDecider = 'rule' | 'model' | 'fallback'

export const suggestions = pgTable('suggestions', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** The person's Coordinator bot row, stored when the suggestion is made: sending it writes to that chat (drizzle/20261101160000). Null on older rows. */
  botId: uuid('botId'),
  source: text('source').$type<SuggestionSource>().notNull(),
  externalId: text('externalId').notNull(),
  action: text('action').$type<SuggestionAction>().notNull(),
  /** The source's own text: the email subject, the Slack message, the PR title. */
  title: text('title').notNull(), url: text('url'), actor: text('actor'),
  shown: boolean('shown').notNull(),
  decidedBy: text('decidedBy').$type<SuggestionDecider>().notNull(),
  /** Rows from before the attention levels; new rows leave it null. */
  probability: real('probability'),
  /** critical, high, ask, normal or low (lib/attention/judgment.ts); null on rows from before it. */
  level: text('level').$type<AttentionLevel>(),
  /** The matter it belongs to (ExternalNotification.matterKey). */
  matterKey: text('matterKey'),
  /** The item as an action for the person (R-45), e.g. 「回复 Kevin：…」; the UI falls back to `title` without it. */
  actionTitle: text('actionTitle'),
  /** Assigned to the person or their review is requested. */
  required: boolean('required').notNull().default(false),
  occurredAt: timestamp('occurredAt', { withTimezone: true }).notNull(),
  dismissedAt: timestamp('dismissedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('suggestions_external_key').on(table.userId, table.source, table.externalId), index('suggestions_user_shown_idx').on(table.userId, table.shown, table.createdAt)])

/**
 * The "早上好" briefing, one per person per local day. `first` is written
 * right after the person connects an app; `daily` at 08:00 the person's time
 * by the briefings cron, or by the first read after 08:00 if the cron has not
 * run (an empty `daily` only marks the day as done). `highlights` are
 * suggestion ids the briefing names.
 */
export const briefings = pgTable('briefings', {
  userId: text('userId').notNull(), localDate: text('localDate').notNull(),
  kind: text('kind').$type<'first' | 'daily'>().notNull(), timeZone: text('timeZone').notNull(),
  highlights: jsonb('highlights').$type<string[]>().notNull(),
  counts: jsonb('counts').$type<Partial<Record<SuggestionSource, number>>>().notNull(),
  total: integer('total').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.localDate] })])

/**
 * A matter from the person's connected apps that reached a routed level
 * (critical, high or ask), and what the Coordinator
 * decided about it (lib/attention/store.ts). Repeated notices about one
 * matter share the row. `state`: `waiting` for a budget or for the matter in
 * hand, `handed` to the Coordinator, then `notified`, `quiet`, `snoozed`
 * (until `runAt`) or `handled` once the person answered.
 */
export const ATTENTION_MATTER_STATES = ['waiting', 'handed', 'notified', 'quiet', 'snoozed', 'handled'] as const

export type AttentionMatterState = (typeof ATTENTION_MATTER_STATES)[number]

export const attentionMatters = pgTable('attention_matters', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  matterKey: text('matterKey').notNull(),
  source: text('source').$type<SuggestionSource>().notNull(),
  /** The latest notice's suggestion row. */
  suggestionId: uuid('suggestionId').references(() => suggestions.id, { onDelete: 'set null' }),
  title: text('title').notNull(), url: text('url'),
  level: text('level').$type<AttentionLevel>().notNull(),
  /** The cost, due window, reversibility and code flag the judgment gave (lib/attention/judgment.ts Assessment). */
  assessment: jsonb('assessment').$type<Record<string, unknown>>().notNull(),
  /** The evidence handed over: the latest notice and its earlier ones. */
  evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull(),
  state: text('state').$type<AttentionMatterState>().notNull(),
  /** The Coordinator's reason for its latest decision. */
  reason: text('reason'),
  /** When a snoozed matter is handed over again. */
  runAt: timestamp('runAt', { withTimezone: true }),
  /** The next handoff is a recheck of a snooze: it spends no handoff budget. */
  recheck: boolean('recheck').notNull().default(false),
  /** The person asked for the reminder: telling them spends no budget. */
  personAsked: boolean('personAsked').notNull().default(false),
  handoffs: integer('handoffs').notNull().default(0),
  handedAt: timestamp('handedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('attention_matters_key').on(table.userId, table.matterKey), index('attention_matters_state_idx').on(table.userId, table.state, table.updatedAt)])

/** One person's settings for matters from connected apps; no row means the defaults. */
export const attentionSettings = pgTable('attention_settings', {
  userId: text('userId').primaryKey(),
  /** The person's switch (lib/attention). Off: nothing is handed to the Coordinator; 建议 still fills. */
  enabled: boolean('enabled').notNull().default(true),
  /** The language the person reads 建议 in (zh-CN or en), for the action lines of lib/suggestions/action-title.ts. */
  locale: text('locale'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/** Where a fact was seen: references only, never the source text. */
export interface UserFactEvidence { source: string; suggestionId?: string; externalId?: string; factIds?: string[]; at: string }

/**
 * One fact in one person's profile (lib/profile), drawn from what reaches them
 * and merged nightly. Facts belong to the person, never to a workspace, and
 * only they see them in 记忆. A fact the person corrected (`userEdited`) is
 * never overwritten by the model. Same fact = same
 * (userId, repository, kind, subjectKey).
 */
export const userFacts = pgTable('user_facts', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /**
   * The work context the fact is true of, as the folded `remoteKey` Mikka
   * already scopes repository settings and secrets by (drizzle/20261111010000).
   * Null is a fact about the person themselves, true wherever they are; a
   * repository fact reaches only a chat whose workspace works in it.
   */
  repository: text('repository'),
  kind: text('kind').$type<UserFactKind>().notNull(),
  /** One line, e.g. 川菜, or Verizon 套餐. */
  subject: text('subject').notNull(),
  /** The subject folded for dedupe (lib/profile/facts.ts subjectKey). */
  subjectKey: text('subjectKey').notNull(),
  /** Structured details: amount, date, time window, place, merchant, items. */
  value: jsonb('value').$type<Record<string, unknown>>().notNull().default({}),
  evidence: jsonb('evidence').$type<UserFactEvidence[]>().notNull().default([]),
  confidence: real('confidence').notNull(),
  firstSeenAt: timestamp('firstSeenAt', { withTimezone: true }).notNull(),
  lastSeenAt: timestamp('lastSeenAt', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }),
  state: text('state').$type<UserFactState>().notNull().default('active'),
  userEdited: boolean('userEdited').notNull().default(false),
  reviewStatus: text('reviewStatus').$type<MemoryReviewStatus>().notNull().default('approved'),
  sourceKind: text('sourceKind').$type<MemorySourceKind>(),
  sourceId: text('sourceId'),
  sourceUrl: text('sourceUrl'),
  scopeKind: text('scopeKind').$type<MemoryScopeKind>().notNull().default('global'),
  scopeIds: uuid('scopeIds').array().notNull().default(sql`'{}'::uuid[]`),
  clientRequestId: uuid('clientRequestId'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('user_facts_repository_subject_key').on(table.userId, table.repository, table.kind, table.subjectKey).nullsNotDistinct(), index('user_facts_state_idx').on(table.userId, table.state), index('user_facts_kind_idx').on(table.userId, table.kind), index('user_facts_repository_idx').on(table.userId, table.repository, table.state)])

/** A persisted consolidation answer and the actual facts it derived from. No provider/model attribution is inferred. */
export const userFactDecisions = pgTable('user_fact_decisions', {
  id: uuid('id').primaryKey(),
  userId: text('userId').notNull(),
  factId: uuid('factId').notNull().references(() => userFacts.id, { onDelete: 'cascade' }),
  sourceFactIds: uuid('sourceFactIds').array().notNull(),
  method: text('method').$type<'consolidation_answer'>().notNull(),
  decisionKey: text('decisionKey').notNull(),
  decidedAt: timestamp('decidedAt', { withTimezone: true }).notNull(),
}, table => [unique('user_fact_decisions_request_unique').on(table.userId, table.decisionKey), index('user_fact_decisions_fact_idx').on(table.userId, table.factId)])

/** Short-lived, owner-private snapshot. The main fact is scrubbed immediately on delete. */
export const userFactUndo = pgTable('user_fact_undo', {
  factId: uuid('factId').primaryKey().references(() => userFacts.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(),
  snapshot: jsonb('snapshot').$type<{
    value: Record<string, unknown>; evidence: UserFactEvidence[];
    reviewStatus: MemoryReviewStatus; sourceKind: MemorySourceKind | null;
    sourceId: string | null; sourceUrl: string | null;
  }>().notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
}, table => [index('user_fact_undo_expires_idx').on(table.expiresAt)])

/** Only trusted server-side prompt/consumer events can write actual usage. */
export const userFactUses = pgTable('user_fact_uses', {
  factId: uuid('factId').notNull().references(() => userFacts.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(),
  eventId: uuid('eventId').notNull(),
  targetKind: text('targetKind').$type<'thread' | 'task'>().notNull(),
  targetId: uuid('targetId').notNull(),
  targetUrl: text('targetUrl'),
  usedAt: timestamp('usedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.factId, table.eventId] }),
  index('user_fact_uses_recent_idx').on(table.userId, table.factId, table.usedAt.desc()),
])

/** The local date (YYYY-MM-DD) the nightly consolidation last ran for the person (lib/profile/store.ts). The 记忆 switch is userPreferences.memoryEnabled. */
export const userFactConsolidations = pgTable('user_fact_consolidations', {
  userId: text('userId').primaryKey(),
  consolidatedOn: text('consolidatedOn').notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

export type ProactiveUsageKind = 'extraction'

/** Proactive model calls and tokens per person, UTC day and kind, for the daily cap (lib/profile/store.ts) and cost per person. */
export const proactiveUsage = pgTable('proactive_usage', {
  userId: text('userId').notNull(),
  day: date('day').notNull(),
  kind: text('kind').$type<ProactiveUsageKind>().notNull(),
  calls: integer('calls').notNull().default(0),
  inputTokens: integer('inputTokens').notNull().default(0),
  outputTokens: integer('outputTokens').notNull().default(0),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.day, table.kind] })])

/** Every handoff and decision on a matter; the budgets count `handoff` and `notify` rows (lib/attention/budget.ts). */
export const attentionLog = pgTable('attention_log', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  matterId: uuid('matterId').notNull().references(() => attentionMatters.id, { onDelete: 'cascade' }),
  action: text('action').$type<'handoff' | 'recheck' | 'notify' | 'quiet' | 'snooze' | 'handled'>().notNull(),
  /** Whether it counts against a budget. */
  spends: boolean('spends').notNull(),
  reason: text('reason'),
  runAt: timestamp('runAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('attention_log_budget_idx').on(table.userId, table.action, table.createdAt)])

/** When the person's Composio trigger subscriptions were last checked (lib/suggestions/sources.ts). */
export const suggestionTriggerChecks = pgTable('suggestion_trigger_checks', {
  userId: text('userId').primaryKey(),
  checkedAt: timestamp('checkedAt', { withTimezone: true }).notNull(),
  // Last suggestions-reconcile pass on this person; checkedAt tracks the real-time
  // trigger check instead, so the hourly sweep can walk each person on their own due.
  reconciledAt: timestamp('reconciledAt', { withTimezone: true }),
})

/**
 * Each person's IANA time zone, so the daily briefing is written at 08:00
 * their time (app/api/cron/briefings). The browser's zone, sent when the
 * suggestions list loads, replaces any earlier value; the connect callbacks'
 * IP-derived zone only fills a gap.
 */
export const TIME_ZONE_SOURCES = ['auto', 'manual'] as const

export type TimeZoneSource = (typeof TIME_ZONE_SOURCES)[number]

export const userTimeZones = pgTable('user_time_zones', {
  userId: text('userId').primaryKey(),
  timeZone: text('timeZone').notNull(),
  /** 'manual' once the person picked the zone in Settings; reports then only update detectedTimeZone. */
  source: text('source').$type<TimeZoneSource>().notNull().default('auto'),
  /** The zone the browser or IP last reported. */
  detectedTimeZone: text('detectedTimeZone'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('user_time_zones_zone_idx').on(table.timeZone)])

/** The Coordinator's conversation, one AI SDK model message per row, in `position` order. */
export const coordinatorMessages = pgTable('coordinator_messages', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  botId: uuid('botId').references(() => bots.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  message: jsonb('message').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('coordinator_messages_position_key').on(table.userId, table.botId, table.position).nullsNotDistinct()])

// Deprecated native Coordinator bridge (#312, decision 2026-10-27). Kept, switched off; see docs/architecture/native-coordinator.md.
export const coordinatorRuntimeSettings = pgTable('coordinator_runtime_settings', {
  userId: text('userId').primaryKey(), runtime: jsonb('runtime').notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

export const nativeCoordinatorTurns = pgTable('native_coordinator_turns', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  deviceId: uuid('deviceId').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  holder: text('holder').notNull(), round: integer('round').notNull(), payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('queued'), reply: text('reply'),
  failureDetails: jsonb('failureDetails').$type<RunFailure | null>(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique().on(table.userId, table.holder, table.round), index('native_coordinator_pending_idx').on(table.deviceId, table.status, table.createdAt)])

export const nativeCoordinatorTools = pgTable('native_coordinator_tools', {
  turnId: uuid('turnId').notNull().references(() => nativeCoordinatorTurns.id, { onDelete: 'cascade' }),
  callId: text('callId').notNull(), name: text('name').notNull(), input: jsonb('input').notNull(),
  status: text('status').notNull().default('pending'), output: jsonb('output'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.turnId, table.callId] })])
