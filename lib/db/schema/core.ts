import { pgTable, text, uuid, varchar, jsonb, bigint, integer, real, timestamp, primaryKey, index, unique, uniqueIndex, boolean, check } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { JSONContent } from '@tiptap/core'
import type { WorkspaceBotModel } from '../../bot-models.ts'

export const users = pgTable('user', {
  id: text('id').primaryKey(), name: text('name').notNull(), email: text('email').notNull(), image: text('image'),
})

export const accountDeletionJobs = pgTable('account_deletion_jobs', {
  id: uuid('id').primaryKey(),
  subjectUserId: text('subjectUserId').notNull(),
  subjectEmailHash: text('subjectEmailHash').notNull(),
  requestedAt: timestamp('requestedAt', { withTimezone: true }).notNull().defaultNow(),
  stage: text('stage').notNull(),
  plan: jsonb('plan'),
  pendingObjects: jsonb('pendingObjects').$type<string[]>().notNull().default([]),
  storageNotBefore: timestamp('storageNotBefore', { withTimezone: true }),
  blockedReasons: jsonb('blockedReasons').$type<string[]>().notNull().default([]),
  blockerErrors: jsonb('blockerErrors').$type<Record<string, string>>().notNull().default({}),
  warnings: jsonb('warnings').$type<string[]>().notNull().default([]),
  completedAt: timestamp('completedAt', { withTimezone: true }),
  retentionUntil: timestamp('retentionUntil', { withTimezone: true }),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/** A finished or skipped first-run guide; no row means not yet. */
export const userOnboarding = pgTable('user_onboarding', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  completedAt: timestamp('completedAt', { withTimezone: true }).notNull().defaultNow(),
})

/** Native WebAuthn passkeys (@better-auth/passkey@1.7.12). */
export const passkeys = pgTable('passkey', {
  id: text('id').primaryKey(),
  name: text('name'),
  publicKey: text('publicKey').notNull(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  credentialID: text('credentialID').notNull(),
  counter: integer('counter').notNull().default(0),
  deviceType: text('deviceType').notNull(),
  backedUp: boolean('backedUp').notNull().default(false),
  transports: text('transports'),
  createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow(),
  aaguid: text('aaguid'),
}, table => [
  uniqueIndex('passkey_credential_id_unique').on(table.credentialID),
  index('passkey_user_id_idx').on(table.userId),
])

export const issueMembers = pgTable('issue_members', {
  issueId: uuid('issueId').notNull(), userId: text('userId').notNull(), memberId: text('memberId').notNull(),
  /** Who may invite members and change the task's visibility; see issueMemberRole. */
  role: text('role').$type<'owner' | 'member'>().notNull().default('member'),
  /** Whether this member hears about the task; false mutes it without leaving. */
  subscribed: boolean('subscribed').notNull().default(true),
  /** The account that added this member; null when no inviter was recorded. */
  invitedBy: text('invitedBy'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.issueId, table.memberId] }), index('issue_members_member_idx').on(table.memberId, table.issueId)])

export const issueDocuments = pgTable('issue_documents', {
  issueId: uuid('issueId').primaryKey(), userId: text('userId').notNull(), state: text('state').notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

export const issues = pgTable('issues', {
  /** Immutable issued identity; legacy aliases and publication receipts remain separate. */
  issuedIdentifier: text('issuedIdentifier'),
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** The owner-scope task number, generated from content.attrs.mikka.number (20261031000250). */
  number: bigint('number', { mode: 'number' }).generatedAlwaysAs(sql`CASE WHEN content #>> '{attrs,mikka,number}' ~ '^[1-9][0-9]*$' THEN (content #>> '{attrs,mikka,number}')::bigint END`),
  /** Immutable tenant. NULL is reserved for quarantined historical records. */
  workspaceId: uuid('workspaceId'),
  ownershipState: text('ownershipState').$type<'bound' | 'pending'>().notNull().default('pending'),
  /** Provider policy is independent of tenant membership and the legacy scope label. */
  linearSyncPolicy: text('linearSyncPolicy').$type<'disabled' | 'explicit'>().notNull().default('disabled'),
  title: varchar('title', { length: 200 }).notNull(),
  /**
   * A short title the small model wrote once when the task was created (lib/short-title.ts), and the title it was
   * written from. Lists show it only while `title` still equals `shortTitleFrom`: a person's or Linear's rename wins.
   */
  shortTitle: varchar('shortTitle', { length: 60 }), shortTitleFrom: varchar('shortTitleFrom', { length: 200 }),
  content: jsonb('content').$type<JSONContent>().notNull(),
  status: text('status').notNull(), priority: text('priority').notNull(),
  /** The workspace state (workspace_issue_states). A trigger keeps `status` equal to its category, both ways. */
  stateId: uuid('state_id'),
  // Compatibility label only. workspaceId is the tenant; provider bindings control sync.
  scope: text('scope').$type<'workspace' | 'personal'>().notNull().default('personal'),
  scopeVersion: integer('scopeVersion').notNull().default(1),
  linearSyncBlocked: boolean('linearSyncBlocked').notNull().default(false),
  // Retained for historical receipts. New tasks never infer a tenant from content.
  scopeSetBy: text('scopeSetBy').$type<'agent' | 'user'>().notNull().default('agent'),
  scopeConfidence: real('scopeConfidence'),
  revision: integer('revision').notNull().default(1),
  /** The automation (user_schedules) whose run made this task; null for every other task. */
  sourceScheduleId: uuid('source_schedule_id'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('issues_owner_updated_idx').on(table.userId, table.updatedAt.desc()), index('issues_workspace_updated_idx').on(table.workspaceId, table.updatedAt.desc()),
  index('issues_source_schedule_idx').on(table.sourceScheduleId).where(sql`${table.sourceScheduleId} IS NOT NULL`),
  check('issues_short_title_compact', sql`mikka_issue_short_title_valid(${table.shortTitle})`),
  uniqueIndex('issues_owner_number_key').on(table.userId, table.number).where(sql`${table.number} is not null`)])

/**
 * A workspace's task states (Capy's Issue states). `category` is one of ISSUE_STATUS_CODES and fixes `type`; each
 * category has one default. `name` NULL shows the category's translated name. Seeded by mikka_ensure_issue_states.
 */
export const workspaceIssueStates = pgTable('workspace_issue_states', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  name: varchar('name', { length: 60 }),
  icon: text('icon').notNull(),
  color: text('color').notNull(),
  category: text('category').notNull(),
  type: text('type').$type<'open' | 'closed'>().notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  position: integer('position').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('workspace_issue_states_position_idx').on(table.workspaceId, table.position)])

/** Capy's "Mark as unread" (drizzle/20261120063603_task_reads.sql): a person's own unread flag on a task. */
export const taskReads = pgTable('task_reads', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  issueId: uuid('issue_id').notNull().references(() => issues.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull(),
  unread: boolean('unread').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.issueId] })])

export const teamIssueCreateRequests = pgTable('team_issue_create_requests', {
  requestId: uuid('requestId').primaryKey(), ownerId: text('ownerId').notNull(),
  issueId: uuid('issueId').notNull().unique(), teamId: uuid('teamId').notNull(),
  fingerprint: text('fingerprint').notNull(), status: text('status').$type<'preparing' | 'complete'>().notNull().default('preparing'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
})

export const teamIssuePromotions = pgTable('team_issue_promotions', {
  requestId: uuid('requestId').primaryKey(), ownerId: text('ownerId').notNull(), issueId: uuid('issueId').notNull(),
  teamId: uuid('teamId').notNull(), expectedTeamId: uuid('expectedTeamId'), expectedRevision: integer('expectedRevision').notNull(),
  status: text('status').$type<'preparing' | 'complete' | 'stale'>().notNull().default('preparing'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
})

// The personal issue prefix someone chose; without a row it comes from their email (MIK-46).
/** A desktop browser handoff, bound to the signed-in person before the browser opens. */
export const desktopAuthRequests = pgTable('desktop_auth_requests', {
  stateHash: text('stateHash').primaryKey(),
  // Null until the browser that finished OAuth binds the request to its person.
  userId: text('userId').references(() => users.id, { onDelete: 'cascade' }),
  callback: text('callback').notNull(),
  codeChallenge: text('codeChallenge').notNull(),
  codeHash: text('codeHash'),
  token: text('token'),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  boundAt: timestamp('boundAt', { withTimezone: true }),
  usedAt: timestamp('usedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('desktop_auth_requests_user_idx').on(table.userId, table.expiresAt)])

export const issuePrefixes = pgTable('issue_prefixes', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  prefix: varchar('prefix', { length: 4 }).notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/** A successful issue mutation and its Workflow retry identity commit together. */
export const issueToolCalls = pgTable('issue_tool_calls', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  toolCallId: text('toolCallId').notNull(),
  operation: text('operation').$type<'create_issue' | 'update_issue'>().notNull(),
  inputHash: text('inputHash').notNull(),
  issueId: uuid('issueId').notNull(),
  result: jsonb('result').$type<Record<string, unknown>>().notNull(),
  effects: jsonb('effects').notNull().default([]),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.toolCallId] })])

/**
 * A bot: what a person chats with in the left column. It runs only on Mikka's
 * own harness (AI SDK), never on a coding agent, so it is not a row in `agents`.
 */
export const bots = pgTable('bots', {
  id: uuid('id').primaryKey(),
  /**
   * Who made it, in which workspace: the identity the cloud computer (bot_desktops, #317) keys on too.
   * Null when the owner deleted their account: the bot stays in the shared workspace, paused,
   * 「待接管」 until an admin takes it over (lib/account/delete.ts, takeOverBot). A null owner matches nobody.
   */
  ownerId: text('ownerId').references(() => users.id, { onDelete: 'set null' }),
  workspaceId: uuid('workspaceId').notNull(),
  name: text('name').notNull(),
  /** Null inherits the workspace display name. Independent of the Bot's name and alias. */
  factoryName: text('factoryName'),
  /** Public duties visible to group participants; never populated from private instructions. */
  publicRole: text('publicRole').notNull().default(''),
  /** Private standing instructions for this Bot (≤2000 chars); never exposed to group participants or mixed with agents.instructions. */
  instructions: text('instructions').notNull().default(''),
  /** The bot's look (`look:c=…;h=…`, lib/bot-shapes.ts parseBotLook) or a legacy bloub colour id; `shape` is a bot-avatars body or an old bloub id (botShapeOf). */
  color: text('color').notNull().default('encre'),
  shape: text('shape').notNull().default('cercle'),
  /** Model family a new bot starts with ('mikka' | 'codex' | 'claude'); copied from workspace_settings. */
  model: text('model').$type<WorkspaceBotModel | null>(),
  /** Retired (drizzle/20261120044916): moved into the Environment's repositories. Read only through lib/bot-environment.ts until every caller reads the Environment; never written. */
  repository: text('repository'),
  /** The Environment (workspace database, workspace_environments) whose repositories, setup and variables the Bot works with. No foreign key: the tables live in different databases. */
  environmentId: uuid('environmentId'),
  /** Slack `@Mikka bot=<alias>`: lowercase, 1–32 of [a-z0-9_-], unique in the workspace. */
  alias: text('alias'),
  /** Where tasks this Bot dispatches run unless the task names a place (lib/task-destination.ts). */
  crewTarget: jsonb('crewTarget').$type<import('@/lib/task-destination').TaskDestination>(),
  /** The Agent those tasks run on unless the task names one. */
  defaultAgent: text('defaultAgent').$type<'claude_code' | 'codex'>(),
  /** Distinct Worker IDs in factory_agent_profiles, scoped to this Bot's owner and workspace. */
  defaultProfileId: uuid('defaultProfileId'),
  defaultPlannerId: uuid('defaultPlannerId'),
  defaultReviewerId: uuid('defaultReviewerId'),
  /** Where the Bot itself runs (lib/bot-settings.ts botRunsOnSchema). */
  runsOn: jsonb('runsOn').$type<import('@/lib/bot-settings').BotRunsOn>(),
  /** Monthly credit cap for this bot; null uses workspace_settings.botMonthlyCreditLimit. */
  monthlyCreditLimit: integer('monthlyCreditLimit'),
  /** Set when the owner archived the bot, left, or was suspended. Admin takeover (§8.3) only applies when the owner is no longer an active member, or the owner is null. */
  archivedAt: timestamp('archivedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('bots_distinct_workers', sql`${table.defaultPlannerId} <> ${table.defaultProfileId} AND ${table.defaultReviewerId} <> ${table.defaultProfileId} AND ${table.defaultReviewerId} <> ${table.defaultPlannerId}`),
  unique('bots_id_workspace_owner_key').on(table.id, table.workspaceId, table.ownerId),
  index('bots_owner_workspace_idx').on(table.ownerId, table.workspaceId),
  uniqueIndex('bots_owner_workspace_name_key').on(table.ownerId, table.workspaceId, sql`lower(${table.name})`),
  uniqueIndex('bots_workspace_alias_key').on(table.workspaceId, table.alias).where(sql`${table.alias} IS NOT NULL`),
])

/** People following a Bot they do not own (drizzle/20261120044916). */
export const botSubscribers = pgTable('bot_subscribers', {
  botId: uuid('botId').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.botId, table.userId] }), index('bot_subscribers_user_idx').on(table.userId)])

/** The bot row that is a person's Coordinator in a workspace (drizzle/20261101140000); see lib/coordinator/coordinator-bot.ts. */
export const coordinatorBots = pgTable('coordinator_bots', {
  ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspaceId').notNull(),
  botId: uuid('botId').unique().references(() => bots.id, { onDelete: 'set null' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.ownerId, table.workspaceId] })])

/** Personal execution preferences in the same workspace scope as Bots. The
 * default uses a null label and is stored alongside label rules. */
export const executionRules = pgTable('execution_rules', {
  id: uuid('id').primaryKey(), ownerId: text('ownerId').notNull().references(()=>users.id,{onDelete:'cascade'}),
  workspaceId: uuid('workspaceId').notNull(), label: text('label'),
  place: text('place').notNull(), harness: text('harness').notNull(),
  model: text('model').notNull(), position: integer('position').notNull(),
}, table=>[index('execution_rules_scope_idx').on(table.ownerId,table.workspaceId), uniqueIndex('execution_rules_default_idx').on(table.ownerId,table.workspaceId).where(sql`${table.label} IS NULL`)])

export const botModelChoices = pgTable('bot_model_choices', {
  ownerId:text('ownerId').notNull().references(()=>users.id,{onDelete:'cascade'}),workspaceId:uuid('workspaceId').notNull(),
  botKey:text('botKey').notNull(),bindingId:uuid('bindingId'),
  /** Or a model an API key / custom provider serves (C22); exactly one of the two. */
  apiKeyId:uuid('apiKeyId'),apiKeyModel:text('apiKeyModel'),
  /** Or a catalogue model (`vendor/model`) run on Mikka 额度; a row with none of the three is no choice (decision 2026-11-15-1900). */
  creditsModel:text('creditsModel'),
  /** Reasoning effort for the chat model (lib/model-routing.ts); null is the model's default. */
  effort:text('effort').$type<import('@/lib/model-routing').ModelRoutingEffort>(),
  /** Serving speed for the chat (`standard`, `fast`, `ultrafast`); null is the workspace's default. Used only when the model's provider advertises it. */
  pro: boolean('pro').notNull().default(false),
  /** OpenAI Trusted Access for Cyber (Daybreak) opt-in for the chat model; used only when the selected route grants Daybreak. */
  daybreak: boolean('daybreak').notNull().default(false),
  serviceTier:text('serviceTier').$type<import('@/lib/model-routing').ModelServiceTier>(),
}, table=>[primaryKey({columns:[table.ownerId,table.workspaceId,table.botKey]})])

export const agentSessions = pgTable('agent_sessions', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(), title: varchar('title', { length: 200 }).notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('agent_sessions_user_updated_idx').on(table.userId, table.updatedAt.desc())])

export const agentTurns = pgTable('agent_turns', {
  id: uuid('id').primaryKey(), sessionId: uuid('sessionId').notNull(), userId: text('userId').notNull(),
  prompt: text('prompt').notNull(), completion: text('completion').notNull().default(''),
  status: text('status').$type<'pending' | 'complete' | 'failed' | 'stopped'>().notNull().default('pending'),
  error: text('error'), attemptId: uuid('attemptId').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('agent_turns_session_user_created_idx').on(table.sessionId, table.userId, table.createdAt)])

export const issueVersions = pgTable('issue_versions', {
  id: uuid('id').primaryKey(), issueId: uuid('issueId').notNull(), userId: text('userId').notNull(),
  revision: integer('revision').notNull(), title: varchar('title', { length: 200 }).notNull(),
  content: jsonb('content').$type<JSONContent>().notNull(), status: text('status').notNull(), priority: text('priority').notNull(),
  // Who made the change; set on the server only. Null on rows written before 20261025200000_activity_version_actor.
  actorType: text('actor_type').$type<'user' | 'agent' | 'system'>(), actorId: text('actor_id'),
  sourceRunId: uuid('source_run_id'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
})
