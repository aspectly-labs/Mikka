import type { ExecutionIdentity } from '../../execution-identity'
import { pgTable, text, uuid, varchar, jsonb, bigint, integer, timestamp, primaryKey, index, unique, uniqueIndex, boolean, check } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { RunInputBlock } from '@mikka/protocol/device'
import type { CaptureContentType, CaptureKind, CaptureSource } from '@mikka/protocol/capture'
import type { ArtifactEngine, RichArtifactType } from '@mikka/protocol/open-artifact'
import { bytea } from './types.ts'
import { bots, issues, users } from './core.ts'
import { agentRuns } from './execution.ts'

/** Live messages keep the visible text separate from selected source files.
 * Personal mailbox deliveries have no runId. */
export const runMessages = pgTable('run_messages', {
  id: uuid('id').primaryKey(), runId: uuid('runId').references(() => agentRuns.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(), text: text('text').notNull(),
  fileContext: jsonb('fileContext').$type<RunInputBlock[]>(),
  origin: text('origin').notNull().default('owner'),
  mailboxWakeDepth: integer('mailboxWakeDepth').notNull().default(0),
  deliveredAt: timestamp('deliveredAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('run_messages_run_idx').on(table.runId, table.createdAt)])

/** Group history retains former memberships; agent DMs are exposed only through links. */
export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey(), workspaceId: uuid('workspaceId').notNull(),
  kind: text('kind').$type<'group' | 'agent_dm'>().notNull(), title: text('title').notNull(),
  createdBy: text('createdBy').notNull(), lastPosition: bigint('lastPosition', { mode: 'bigint' }).notNull().default(sql`0`),
  creationPurpose: text('creationPurpose').notNull().default('group'),
  conversationArchivedAt: timestamp('conversationArchivedAt', { withTimezone: true }),
  conversationPinnedAt: timestamp('conversationPinnedAt', { withTimezone: true }),
  conversationRestoredAt: timestamp('conversationRestoredAt', { withTimezone: true }),
  // Optional owner-designated current group agent; never inferred or backfilled.
  leadAgentId: uuid('leadAgentId'),
  leadBotId: uuid('leadBotId'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
})

export const conversationMembers = pgTable('conversation_members', {
  conversationId: uuid('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  memberType: text('memberType').$type<'user' | 'agent' | 'bot'>().notNull(), memberId: text('memberId').notNull(),
  role: text('role').$type<'owner' | 'member'>().notNull(),
  joinedAt: timestamp('joinedAt', { withTimezone: true }).notNull().defaultNow(), leftAt: timestamp('leftAt', { withTimezone: true }),
}, t => [primaryKey({ columns: [t.conversationId, t.memberType, t.memberId] }), index('conversation_members_identity_idx').on(t.memberType, t.memberId)])

export const conversationMessages = pgTable('conversation_messages', {
  id: uuid('id').primaryKey(), conversationId: uuid('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  position: bigint('position', { mode: 'bigint' }).notNull(), authorType: text('authorType').$type<'user' | 'agent' | 'bot'>().notNull(),
  authorId: text('authorId').notNull(), body: text('body').notNull(), mentions: jsonb('mentions').notNull().default([]),
  replyToId: uuid('replyToId'), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [unique('conversation_messages_position_key').on(t.conversationId, t.position), index('conversation_messages_timeline_idx').on(t.conversationId, t.position.desc())])

/**
 * A person's own state for one chat, keyed by the bot's id or a group chat's conversation id: 置顶 and 通知
 * (drizzle/20261101020600), and the home list's hidden, marked-unread and drag order (drizzle/20261105203000).
 */
export const chatPreferences = pgTable('chat_preferences', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }), chatKey: text('chatKey').notNull(),
  pinned: boolean('pinned').notNull().default(false), muted: boolean('muted').notNull().default(false),
  hidden: boolean('hidden').notNull().default(false), markedUnread: boolean('markedUnread').notNull().default(false),
  pinOrder: integer('pinOrder'), listOrder: integer('listOrder'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.userId, t.chatKey] })])

/** A person's pinned pull requests in one workspace (drizzle/20261120045013). `pullKey` is githubPullRequestKey(url). */
export const pullPins = pgTable('pull_pins', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }), workspaceId: uuid('workspaceId').notNull(),
  pullKey: text('pullKey').notNull(), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.userId, t.workspaceId, t.pullKey] })])

/** A person's saved list views (drizzle/20261120045013, lib/saved-views.ts). `filters` is the list's own shape. */
export const savedViews = pgTable('saved_views', {
  id: uuid('id').primaryKey(), ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspaceId').notNull(), scope: text('scope').$type<'pulls' | 'threads' | 'tasks'>().notNull(),
  name: text('name').notNull(), filters: jsonb('filters').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [unique('saved_views_ownerId_workspaceId_scope_name_key').on(t.ownerId, t.workspaceId, t.scope, t.name)])

/** A person's reaction to a bot-chat or group-chat message: one emoji each (drizzle/20261101020500). No FK: the message is in either table. */
export const messageReactions = pgTable('message_reactions', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }), messageId: uuid('messageId').notNull(),
  emoji: text('emoji').notNull(), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.userId, t.messageId] }), index('message_reactions_message_idx').on(t.messageId)])

// Same names/types as unmerged MIK-8 (#69); deliberately no FK: 'coordinator' is also a valid id.
export const conversationReads = pgTable('conversation_reads', {
  userId: text('userId').notNull(), conversationId: text('conversationId').notNull(),
  lastReadPosition: integer('lastReadPosition').notNull().default(0), lastReadMessageId: text('lastReadMessageId'),
  runReadAt: timestamp('runReadAt', { withTimezone: true }), manuallyUnread: boolean('manuallyUnread').notNull().default(false),
  unreadRevision: integer('unreadRevision').notNull().default(0),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.userId, t.conversationId] })])

export const conversationLinks = pgTable('conversation_links', {
  id: uuid('id').primaryKey(), sourceConversationId: uuid('sourceConversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  linkedConversationId: uuid('linkedConversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  anchorPosition: bigint('anchorPosition', { mode: 'bigint' }).notNull(), firstPosition: bigint('firstPosition', { mode: 'bigint' }).notNull(),
  lastPosition: bigint('lastPosition', { mode: 'bigint' }).notNull(), messageCount: bigint('messageCount', { mode: 'bigint' }).notNull(),
}, t => [index('conversation_links_source_idx').on(t.sourceConversationId, t.anchorPosition)])

/** Group execution queue/corrections are scoped through conversation membership. */
export const groupTurns = pgTable('group_turns', {
  messageId: uuid('messageId').primaryKey().references(() => conversationMessages.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(),
  status: text('status').$type<'queued' | 'running' | 'complete' | 'failed'>().notNull().default('queued'),
  agentId: uuid('agentId'), activeRunId: uuid('activeRunId'), route: jsonb('route'), error: text('error'),
  botId: uuid('botId'), modelSelections: jsonb('modelSelections').notNull().default({}),
  decisionAttempts: integer('decisionAttempts').notNull().default(0),
  nextDecisionAt: timestamp('nextDecisionAt', { withTimezone: true }),
  trace: jsonb('trace').notNull().default({}),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('group_turns_queue_idx').on(t.conversationId, t.status, t.createdAt)])

export const groupRoutingCorrections = pgTable('group_routing_corrections', {
  messageId: uuid('messageId').primaryKey().references(() => conversationMessages.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  message: text('message').notNull(), wrongId: uuid('wrongId').notNull(), rightId: uuid('rightId'), decisionExecution: jsonb('decisionExecution'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('group_routing_corrections_recent_idx').on(t.conversationId, t.createdAt.desc())])

export const groupDecisionFeedback = pgTable('group_decision_feedback', {
  id: uuid('id').primaryKey(),
  conversationId: uuid('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  messageId: uuid('messageId').notNull().references(() => groupTurns.messageId, { onDelete: 'cascade' }),
  userId: text('userId').notNull(), source: text('source').notNull(), kind: text('kind').notNull(), targetId: uuid('targetId'),
  sourceMessageId: uuid('sourceMessageId').references(() => conversationMessages.id, { onDelete: 'set null' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, t => [index('group_decision_feedback_conversation_idx').on(t.conversationId, t.createdAt.desc()), uniqueIndex('group_decision_feedback_receipt_idx').on(t.messageId, t.userId, t.source, t.kind)])

// --- Artifacts ---------------------------------------------------------------
//
// A document (Markdown) or web page (HTML) an agent hands over through the MCP
// tool `submit_artifact` (lib/artifacts). Each version's file sits in R2 under
// `storageKey`, immutable; this table keeps who, when and which version.

export const ARTIFACT_KINDS = ['markdown', 'html'] as const

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** Immutable tenant; unresolved legacy artifacts remain quarantined. */
  workspaceId: uuid('workspaceId'),
  kind: text('kind').$type<ArtifactKind>().notNull(),
  /** Unified catalog engine (`'native'` for Neon/R2 markdown+html, `'open_artifact'` for Cloudflare-hosted rich artifacts). */
  engine: text('engine').$type<ArtifactEngine>().notNull().default('native'),
  /** External document ID in Open Artifact host when `engine === 'open_artifact'`. */
  externalId: text('externalId'),
  /** Specific rich artifact type when populated (e.g. `docs`, `slides`, `design`, `whiteboard`, `sheets`, `data`, `motion`, `page`). */
  artifactType: text('artifactType').$type<RichArtifactType>(),
  title: varchar('title', { length: 200 }).notNull(),
  /** The run that made it; null when an agent outside a run (OAuth) sent it. */
  runId: uuid('runId').references(() => agentRuns.id, { onDelete: 'set null' }),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'set null' }),
  latestVersion: integer('latestVersion').notNull().default(1),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('artifacts_user_idx').on(table.userId, table.updatedAt),
  index('artifacts_run_idx').on(table.runId),
  uniqueIndex('artifacts_open_artifact_external_id_uidx')
    .on(table.externalId)
    .where(sql`${table.engine} = 'open_artifact' AND ${table.externalId} IS NOT NULL`),
])

export const artifactVersions = pgTable('artifact_versions', {
  /** Immutable author/resource/payer provenance; null means historical or external OAuth. */
  executionIdentity: jsonb('executionIdentity').$type<ExecutionIdentity | null>(),
  id: uuid('id').primaryKey(),
  artifactId: uuid('artifactId').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  /** Object key in the artifacts bucket. */
  storageKey: text('storageKey').notNull(),
  /** The file itself, only where no bucket is configured (previews, tests); production always uses R2. */
  inlineContent: text('inlineContent'),
  sha256: text('sha256').notNull(), size: integer('size').notNull(),
  /** Who made this version: the agent's name or the OAuth client's. */
  authorName: text('authorName').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('artifact_versions_version_key').on(table.artifactId, table.version)])

/** A scoped link at /a/<token>. Only the token's hash is stored; revoking ends it. */
export const artifactShares = pgTable('artifact_shares', {
  id: uuid('id').primaryKey(),
  artifactId: uuid('artifactId').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull(), createdBy: text('createdBy').notNull(),
  visibility: text('visibility').$type<'private' | 'workspace' | 'link'>().notNull().default('link'),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('artifact_shares_token_key').on(table.tokenHash), index('artifact_shares_artifact_idx').on(table.artifactId)])

// --- Run captures ------------------------------------------------------------
//
// Screenshots and screen recordings a thread keeps as evidence (lib/captures).
// Binary, immutable and unversioned, so they are not artifacts: a capture is
// one file in the artifacts bucket under `storageKey`, bound to its run.

export const RUN_CAPTURE_STATUSES = ['recording', 'uploading', 'ready', 'failed'] as const

export type RunCaptureStatus = (typeof RUN_CAPTURE_STATUSES)[number]

export const runCaptures = pgTable('run_captures', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'set null' }),
  botId: uuid('botId').references(() => bots.id, { onDelete: 'set null' }),
  kind: text('kind').$type<CaptureKind>().notNull(),
  contentType: text('contentType').$type<CaptureContentType>().notNull(),
  source: text('source').$type<CaptureSource>().notNull(),
  status: text('status').$type<RunCaptureStatus>().notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  /** Object key in the artifacts bucket; set once the file is there. */
  storageKey: text('storageKey'),
  /** The file itself, only where no bucket is configured (previews, tests); production always uses R2. */
  inlineContent: bytea('inlineContent'),
  /** Declared by the uploader until the file is ready, then measured. */
  size: integer('size'), sha256: text('sha256'),
  durationMs: integer('durationMs'),
  /** A cloud computer recording: the desktop it records and when it stops by itself. */
  display: integer('display'),
  expiresAt: timestamp('expiresAt', { withTimezone: true }),
  /** When the recording itself began (ffmpeg up); the timeline's zero. */
  startedAt: timestamp('startedAt', { withTimezone: true }),
  error: text('error'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('run_captures_run_idx').on(table.runId, table.createdAt),
  index('run_captures_user_idx').on(table.userId, table.createdAt),
  uniqueIndex('run_captures_recording_key').on(table.runId).where(sql`${table.status} = 'recording'`),
])

/** A private poster derived from one immutable recording, with the same access boundary. */
export const runCapturePosters = pgTable('run_capture_posters', {
  captureId: uuid('captureId').primaryKey().references(() => runCaptures.id, { onDelete: 'cascade' }),
  captureSha256: text('captureSha256').notNull(),
  storageKey: text('storageKey').notNull(), inlineContent: bytea('inlineContent'),
  size: integer('size').notNull(), sha256: text('sha256').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('run_capture_posters_captureSha256_check', sql`${table.captureSha256} ~ '^[a-f0-9]{64}$'`),
  check('run_capture_posters_size_check', sql`${table.size}>0 AND ${table.size}<=256000`),
  check('run_capture_posters_sha256_check', sql`${table.sha256} ~ '^[a-f0-9]{64}$'`),
])

/** A recording's timeline (Figma 13): what the agent did, in its own words, and when. */
export const runCaptureSteps = pgTable('run_capture_steps', {
  id: uuid('id').primaryKey(),
  captureId: uuid('captureId').notNull().references(() => runCaptures.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(),
  atMs: integer('atMs').notNull(),
  /** Observed action duration ending at atMs. Historical steps and marks leave it null. */
  durationMs: integer('durationMs'),
  label: varchar('label', { length: 200 }).notNull(),
  source: text('source').$type<'action' | 'mark'>().notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('run_capture_steps_capture_idx').on(table.captureId, table.atMs)])

/** A read-only link anyone can open to a thread's transcript, as `run_capture_shares`:
 * only the token's hash is stored; revoking ends it (#2936). */
export const runThreadShares = pgTable('run_thread_shares', {
  id: uuid('id').primaryKey(),
  runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull(), createdBy: text('createdBy').notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('run_thread_shares_token_key').on(table.tokenHash), index('run_thread_shares_run_idx').on(table.runId)])

/** A link anyone can open, as `artifact_shares`: only the token's hash is stored; revoking ends it. */
export const runCaptureShares = pgTable('run_capture_shares', {
  id: uuid('id').primaryKey(),
  captureId: uuid('captureId').notNull().references(() => runCaptures.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull(), createdBy: text('createdBy').notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('run_capture_shares_token_key').on(table.tokenHash), index('run_capture_shares_capture_idx').on(table.captureId)])

/**
 * The write receipt for something an agent does in the person's own accounts
 * (send an email, create or change a calendar event, an app tool call, or an
 * agent-run write). It is inserted `running` before dispatch, with no
 * `decidedAt`, then becomes `done` or `failed`; an `operationUncertain` result
 * stays `running` and is never resent. Nothing waits for approval
 * (ADR 2026-11-27-1615): `pending` and a `decidedAt` exist only on older rows,
 * and drizzle/20261127162323_retire_write_approvals.sql closed every `pending`
 * one as `declined` (error `approvalRetired`); the reconcile sweep
 * (lib/operations/write-receipt-sweep.ts) closes any late one the same way and
 * reads back a run-bound receipt still `running` after its run ended (never
 * resending it; unsent ones become `failed` / `writeRunEnded`). A sent one it
 * may no longer read back, because its Bot was taken over or its owner lost the
 * workspace or the connection, becomes `failed` / `writeUnconfirmed`, which
 * still reads as an unknown outcome. `readbackAttemptAt` (raw SQL column) orders
 * the sweep's picks so receipts it cannot settle never starve newer ones.
 * `context` is the prepared context the write was bound to, such as the event being changed.
 */
export const PENDING_ACTION_STATUSES = ['pending', 'running', 'done', 'failed', 'declined'] as const

export type PendingActionStatus = (typeof PENDING_ACTION_STATUSES)[number]

export const pendingActions = pgTable('pending_actions', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** The bot whose chat proposed it (the Coordinator's bot row too): the decision goes back there (drizzle/20261101160000). Null on older rows. */
  botId: uuid('botId'),
  action: text('action').notNull(),
  connectedAccountId: text('connectedAccountId'),
  input: jsonb('input').$type<Record<string, unknown>>().notNull(),
  context: jsonb('context').$type<Record<string, unknown> | null>(),
  status: text('status').$type<PendingActionStatus>().notNull().default('pending'),
  result: jsonb('result').$type<Record<string, unknown> | null>(), error: text('error'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp('decidedAt', { withTimezone: true }),
}, table => [index('pending_actions_user_status_idx').on(table.userId, table.status, table.createdAt)])

/** The right column's per-thread layout, kept per viewer (#2935). */
export const threadPanelStates = pgTable('thread_panel_states', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The thread's identity: its chain's root run, so two threads on one task keep separate layouts. */
  runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  tabs: jsonb('tabs').$type<string[]>().notNull().default([]),
  active: text('active').notNull().default(''),
  open: boolean('open').notNull().default(false),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.runId] })])
