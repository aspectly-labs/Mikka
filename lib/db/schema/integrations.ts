import { pgTable, text, uuid, varchar, jsonb, bigint, integer, timestamp, primaryKey, index, uniqueIndex, boolean } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { bots, issues, users } from './core.ts'
import { agentRuns } from './execution.ts'

/** A Slack thread started with `@Mikka bot=<alias>` and the Bot its later replies go to (lib/slack/thread-bots.ts). */
export const slackThreadBots = pgTable('slack_thread_bots', {
  linkId: uuid('linkId').notNull(),
  channelId: text('channelId').notNull(),
  threadTs: text('threadTs').notNull(),
  ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  botId: uuid('botId').notNull().references(() => bots.id, { onDelete: 'cascade' }),
  /** The Mikka thread (root run) this Slack thread is bound to (#2936); null keeps the old bot routing. */
  boundRunId: uuid('boundRunId').references(() => agentRuns.id, { onDelete: 'set null' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.linkId, table.channelId, table.threadTs] }), index('slack_thread_bots_bot_idx').on(table.botId)])

/** OAuth grants and sync state live beside issues so webhook inbox/outbox writes are atomic. */
export const linearOAuthStates = pgTable('linear_oauth_states', {
  stateHash: text('stateHash').primaryKey(), userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  verifier: text('verifier').notNull(), expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
})

export const linearConnections = pgTable('linear_connections', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  linearUserId: text('linearUserId').notNull(), organizationId: text('organizationId').notNull(), organizationName: text('organizationName').notNull(),
  accessToken: text('accessToken').notNull(), refreshToken: text('refreshToken').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(), revokedAt: timestamp('revokedAt', { withTimezone: true }), authAttemptId: text('authAttemptId'), reauthorizedAt: timestamp('reauthorizedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

export const linearTeamSyncs = pgTable('linear_team_syncs', {
  id: uuid('id').primaryKey(), ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** Explicit provider binding; legacy rows need a verified workspace choice. */
  workspaceId: uuid('workspaceId'),
  linearTeamId: text('linearTeamId').notNull().unique(), linearTeamKey: text('linearTeamKey').notNull(), linearTeamName: text('linearTeamName').notNull(),
  active: boolean('active').notNull().default(true), lastError: text('lastError'), lastErrorAt: timestamp('lastErrorAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('linear_team_syncs_owner_idx').on(table.ownerId, table.active), uniqueIndex('linear_team_syncs_one_active_per_workspace_key').on(table.ownerId, table.workspaceId).where(sql`${table.active} and ${table.workspaceId} is not null`)])

/** One immutable remote identity per workspace scope generation. Reservation
 * commits before provider IO, so an ambiguous response is retried with this ID. */
export const linearIssuePublications = pgTable('linear_issue_publications', {
  id: uuid('id').primaryKey(), issueId: uuid('issueId').notNull().references(() => issues.id, { onDelete: 'cascade' }),
  ownerId: text('ownerId').notNull(), teamSyncId: uuid('teamSyncId').notNull(),
  scopeVersion: integer('scopeVersion').notNull(), linearIssueId: text('linearIssueId').notNull().unique(),
  writePending: boolean('writePending').notNull().default(false),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp('retiredAt', { withTimezone: true }),
}, table => [uniqueIndex('linear_issue_publications_scope_key').on(table.issueId, table.scopeVersion), uniqueIndex('linear_issue_publications_active_key').on(table.issueId).where(sql`${table.retiredAt} is null`)])

export const linearIssueLinks = pgTable('linear_issue_links', {
  externalTargetVerified: boolean('externalTargetVerified').notNull().default(false),
  publicationId: uuid('publicationId').references(() => linearIssuePublications.id, { onDelete: 'set null' }),
  id: uuid('id').primaryKey(), issueId: uuid('issueId').notNull().unique().references(() => issues.id, { onDelete: 'cascade' }),
  ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  teamSyncId: uuid('teamSyncId').notNull().references(() => linearTeamSyncs.id, { onDelete: 'cascade' }),
  linearIssueId: text('linearIssueId').notNull().unique(), linearIdentifier: text('linearIdentifier').notNull(), linearDescriptionHash: text('linearDescriptionHash'),
  syncStatus: text('syncStatus').notNull().default('synced'), lastError: text('lastError'),
  appSyncedAt: timestamp('appSyncedAt', { withTimezone: true }), linearUpdatedAt: timestamp('linearUpdatedAt', { withTimezone: true }),
  remoteRemovedAt: timestamp('remoteRemovedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('linear_issue_links_team_idx').on(table.teamSyncId)])

/** A durable deny-list for detached remote identities. Kept separately from
 * active links so delayed webhooks and imports cannot publish a personal task. */
export const linearIssueDetachments = pgTable('linear_issue_detachments', {
  linearIssueId: text('linearIssueId').primaryKey(),
  issueId: uuid('issueId').notNull(), ownerId: text('ownerId').notNull(),
  teamSyncId: uuid('teamSyncId'), linearIdentifier: text('linearIdentifier'),
  sourceLinkId: uuid('sourceLinkId').unique(), publicationId: uuid('publicationId'),
  externalTargetVerified: boolean('externalTargetVerified').notNull().default(false),
  archivedAt: timestamp('archivedAt', { withTimezone: true }),
  detachedAt: timestamp('detachedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('linear_issue_detachments_issue_idx').on(table.issueId)])

export const linearCommentLinks = pgTable('linear_comment_links', {
  id: uuid('id').primaryKey(), issueLinkId: uuid('issueLinkId').notNull().references(() => linearIssueLinks.id, { onDelete: 'cascade' }),
  threadId: text('threadId').notNull(), messageId: text('messageId').notNull(), authorUserId: text('authorUserId'), linearCommentId: text('linearCommentId').notNull().unique(),
  parentLinearCommentId: text('parentLinearCommentId'), bodyHash: text('bodyHash').notNull(), syncStatus: text('syncStatus').notNull().default('pending'), lastError: text('lastError'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('linear_comment_links_local_key').on(table.issueLinkId, table.threadId, table.messageId)])

export const linearSyncOutbox = pgTable('linear_sync_outbox', {
  operation: text('operation').$type<'sync' | 'archive'>().notNull().default('sync'), archiveTarget: jsonb('archiveTarget'),
  scopeVersion: integer('scopeVersion').notNull().default(1), claimToken: uuid('claimToken'),
  id: uuid('id').primaryKey(), issueId: uuid('issueId').notNull().references(() => issues.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('queued'), attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('availableAt', { withTimezone: true }).notNull().defaultNow(), lastError: text('lastError'),
  lastAttemptAt: timestamp('lastAttemptAt', { withTimezone: true }), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('linear_sync_outbox_ready_idx').on(table.status, table.availableAt)])

export const linearSyncInbox = pgTable('linear_sync_inbox', {
  deliveryId: text('deliveryId').primaryKey(), organizationId: text('organizationId').notNull(), eventType: text('eventType').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(), status: text('status').notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0), availableAt: timestamp('availableAt', { withTimezone: true }).notNull().defaultNow(),
  lastError: text('lastError'), lastAttemptAt: timestamp('lastAttemptAt', { withTimezone: true }),
  receivedAt: timestamp('receivedAt', { withTimezone: true }).notNull().defaultNow(), processedAt: timestamp('processedAt', { withTimezone: true }),
}, table => [index('linear_sync_inbox_ready_idx').on(table.status, table.availableAt)])

/** A verified owner/repository binding. Installation tokens are never stored. */
/** Plugins → GitHub connection, separate from the login identity; one GitHub account may serve many users. Tokens are sealed like Better Auth's. */
export const githubConnections = pgTable('github_connections', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  githubAccountId: text('githubAccountId').notNull(), githubLogin: text('githubLogin').notNull(),
  accessToken: text('accessToken').notNull(), refreshToken: text('refreshToken'),
  accessTokenExpiresAt: timestamp('accessTokenExpiresAt', { withTimezone: true }), refreshTokenExpiresAt: timestamp('refreshTokenExpiresAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

export const githubRepositoryInstallations = pgTable('github_repository_installations', {
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  remoteKey: text('remoteKey').notNull(),
  githubAccountId: text('githubAccountId').notNull(),
  installationId: bigint('installationId', { mode: 'number' }).notNull(),
  repositoryId: bigint('repositoryId', { mode: 'number' }).notNull(),
  verifiedAt: timestamp('verifiedAt', { withTimezone: true }).notNull().defaultNow(),
  /** Written by the push-grant check removed in decision 2026-11-02-1600; kept for old rows, no longer read or written. */
  pushGrantedAt: timestamp('pushGrantedAt', { withTimezone: true }),
}, table => [primaryKey({ columns: [table.userId, table.remoteKey] })])

/**
 * Per Composio connected account: the provider email read at connect time and
 * whether it is the account bots use for its toolkit (one default per person
 * and toolkit). Tokens stay in Composio.
 */
export const composioAccounts = pgTable('composio_accounts', {
  accountId: text('accountId').primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  toolkit: text('toolkit').notNull(),
  email: text('email'),
  /** When the provider gave a final answer on the email (found or not), so it is asked once. */
  emailCheckedAt: timestamp('emailCheckedAt', { withTimezone: true }),
  /** The last try, final or not; a failed try waits about an hour before the next. */
  lastAttemptAt: timestamp('lastAttemptAt', { withTimezone: true }),
  /** When the provider refused the person's authorization (a revoked or expired token); cleared once it works again or is reconnected. */
  needsReconnectAt: timestamp('needsReconnectAt', { withTimezone: true }),
  isDefault: boolean('isDefault').notNull().default(false),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index('composio_accounts_user_idx').on(table.userId, table.toolkit),
  uniqueIndex('composio_accounts_default_key').on(table.userId, table.toolkit).where(sql`"isDefault"`),
])

/**
 * An OAuth client, such as Claude Code or Codex, registered with the OAuth
 * provider plugin in lib/auth.ts. The plugin owns this table (0009); only the
 * columns the app reads are listed.
 */
export const oauthClients = pgTable('oauthClient', {
  id: text('id').primaryKey(), clientId: text('clientId').notNull().unique(),
  name: text('name'), uri: text('uri'),
})

export const telegramLinks = pgTable('telegram_links', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  telegramUserId: text('telegramUserId').notNull(),
  telegramUserName: text('telegramUserName'),
  linkedAt: timestamp('linkedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('telegram_links_telegram_user_key').on(table.telegramUserId)])

export const telegramLinkTokens = pgTable('telegram_link_tokens', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('telegram_link_tokens_hash_key').on(table.tokenHash)])

export const telegramConversations = pgTable('telegram_conversations', {
  threadId: text('threadId').primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'set null' }),
  draftTitle: varchar('draftTitle', { length: 200 }),
  draftDescription: text('draftDescription').notNull().default(''),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('telegram_conversations_user_idx').on(table.userId)])
