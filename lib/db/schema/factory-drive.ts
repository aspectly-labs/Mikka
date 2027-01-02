import type { SendKey } from '../../send-key'
import { pgTable, text, uuid, jsonb, bigint, integer, timestamp, primaryKey, index, unique, uniqueIndex, boolean, check, foreignKey } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { WorkspaceBotModel } from '../../bot-models.ts'
import { bytea } from './types.ts'
import { issues, users } from './core.ts'
import { threads } from './execution.ts'

// Factory #192 uses existing issues, Coordinator events and Harness runs.
export const factoryTasks = pgTable('factory_tasks', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  workspaceId: uuid('workspaceId'),
  botId: uuid('botId'),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'cascade' }),
  threadId: uuid('threadId').references(() => threads.id, { onDelete: 'cascade' }),
  scopeVersion: integer('scopeVersion'),
  sourceEventId: uuid('sourceEventId'),
  route: jsonb('route').$type<import('../../factory/contract').FactoryRoute>().notNull(),
  stage: text('stage').$type<import('../../factory/contract').FactoryStage>().notNull(),
  status: text('status').$type<import('../../factory/contract').FactoryStatus>().notNull(),
  revision: integer('revision').notNull().default(1), attemptId: uuid('attemptId').notNull(), candidateId: uuid('candidateId'),
  reason: text('reason').notNull(), createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  unique('factory_tasks_source_key').on(table.userId, table.issueId, table.sourceEventId),
  index('factory_tasks_owner_issue_idx').on(table.userId, table.issueId, table.updatedAt),
  check('factory_tasks_subject_check', sql`(${table.issueId} IS NOT NULL) OR (${table.threadId} IS NOT NULL)`),
  uniqueIndex('factory_tasks_thread_only_uidx').on(table.threadId).where(sql`(${table.threadId} IS NOT NULL) AND (${table.issueId} IS NULL)`),
])

export const factoryCandidates = pgTable('factory_candidates', {
  kind: text('kind').$type<'repository' | 'report' | 'deliverable'>().notNull().default('repository'),
  previewDatabaseBranch: text('previewDatabaseBranch'), machineName: text('machineName'),
  id: uuid('id').primaryKey(), taskId: uuid('taskId').notNull().references(() => factoryTasks.id, { onDelete: 'cascade' }),
  sha: text('sha'), repository: text('repository').notNull(), environment: text('environment').notNull(), scope: text('scope').notNull(),
  runId: uuid('runId').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('factory_candidates_task_id_key').on(table.taskId, table.id)])

export const factoryDeliverableAcceptances = pgTable('factory_deliverable_acceptances', {
  id: uuid('id').primaryKey(), taskId: uuid('taskId').notNull().references(() => factoryTasks.id, { onDelete: 'cascade' }),
  candidateId: uuid('candidateId').notNull(), userId: text('userId').notNull(), sessionId: text('sessionId').notNull(), eventId: uuid('eventId').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [unique('factory_deliverable_acceptances_task_candidate_key').on(table.taskId,table.candidateId),unique('factory_deliverable_acceptances_user_event_key').on(table.userId,table.eventId)])

export const factoryAttempts = pgTable('factory_attempts', {
  id: uuid('id').primaryKey(), taskId: uuid('taskId').notNull().references(() => factoryTasks.id, { onDelete: 'cascade' }),
  stage: text('stage').$type<import('../../factory/contract').FactoryStage>().notNull(), ordinal: integer('ordinal').notNull(), position: integer('position').notNull(),
  status: text('status').$type<import('../../factory/contract').FactoryStatus>().notNull(), candidateId: uuid('candidateId'),
  runId: uuid('runId'), sessionId: text('sessionId'), reason: text('reason').notNull(),
  output: jsonb('output').$type<Record<string, unknown>>().notNull().default({}),
  evidence: jsonb('evidence').$type<import('../../factory/contract').FactoryEvidence[]>().notNull().default([]),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(), finishedAt: timestamp('finishedAt', { withTimezone: true }),
}, table => [unique('factory_attempts_task_stage_ordinal_key').on(table.taskId, table.stage, table.ordinal), unique('factory_attempts_task_position_key').on(table.taskId, table.position), unique('factory_attempts_task_id_key').on(table.taskId, table.id), uniqueIndex('factory_attempts_one_run_key').on(table.runId).where(sql`${table.runId} IS NOT NULL`), index('factory_attempts_run_idx').on(table.runId)])

export const factoryEvents = pgTable('factory_events', {
  taskId: uuid('taskId').notNull().references(() => factoryTasks.id, { onDelete: 'cascade' }), eventId: uuid('eventId').notNull(),
  request: jsonb('request').$type<Record<string, unknown>>().notNull(), result: jsonb('result').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.taskId, table.eventId] })])

export const PUSH_WHEN = ['always', 'away'] as const

export type PushWhen = (typeof PUSH_WHEN)[number]

export const userPreferences = pgTable('user_preferences', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  pushDecide: boolean('pushDecide').notNull().default(true),
  pushReview: boolean('pushReview').notNull().default(true),
  pushFinished: boolean('pushFinished').notNull().default(true),
  pushBriefing: boolean('pushBriefing').notNull().default(true),
  organizationInvitationEmails: boolean('organizationInvitationEmails').notNull().default(true),
  pushWhen: text('pushWhen').$type<PushWhen>().notNull().default('always'),
  memoryEnabled: boolean('memoryEnabled').notNull().default(true),
  /** The chat composer's send key: Enter (Shift+Enter breaks the line) or ⌘/Ctrl+Enter (Enter breaks the line). */
  sendKey: text('sendKey').$type<SendKey>().notNull().default('enter'),
  /** The person's own instructions for the Coordinator and their Bots, at most 2000 characters. */
  personalInstructions: text('personalInstructions').notNull().default(''),
  /** 每日建议: the 08:00 briefing. Needs memoryEnabled. */
  dailySuggestions: boolean('dailySuggestions').notNull().default(true),
  /** Composio app id -> false for each app turned off as a suggestions source; a missing app is on. */
  suggestionSources: jsonb('suggestionSources').$type<Record<string, boolean>>().notNull().default({}),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A picture the person uploaded for their profile (lib/account/avatar.ts).
 * `user.image` points at /api/avatars/<userId>/<sha256>; the bytes live in R2
 * under `storageKey`, or in `inlineContent` where no bucket is configured.
 */
export const userAvatars = pgTable('user_avatars', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  sha256: text('sha256').notNull(),
  contentType: text('contentType').$type<'image/png' | 'image/jpeg' | 'image/webp'>().notNull(),
  size: integer('size').notNull(),
  storageKey: text('storageKey'),
  inlineContent: bytea('inlineContent'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * 「导出我的数据」: one emailed download link. Only the token's hash is kept;
 * the file is built when its owner opens the link (lib/account/export.ts).
 */
export const accountDataExports = pgTable('account_data_exports', {
  id: uuid('id').primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('tokenHash').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  downloadedAt: timestamp('downloadedAt', { withTimezone: true }),
  activeDownloadId: uuid('activeDownloadId'),
  activeDownloadExpiresAt: timestamp('activeDownloadExpiresAt', { withTimezone: true }),
}, table => [uniqueIndex('account_data_exports_token_key').on(table.tokenHash), index('account_data_exports_user_created_idx').on(table.userId, table.createdAt)])

/** Workspace-level defaults and usage limits (settings › Bots, Usage). Null means unset / unlimited. */
export const workspaceSettings = pgTable('workspace_settings', {
  workspaceId: uuid('workspaceId').primaryKey(),
  defaultModel: text('defaultModel').$type<WorkspaceBotModel | null>(),
  defaultRepository: text('defaultRepository'),
  monthlyCreditLimit: integer('monthlyCreditLimit'),
  botMonthlyCreditLimit: integer('botMonthlyCreditLimit'),
  backgroundDailyCreditLimit: integer('backgroundDailyCreditLimit'),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/** A live key's post-commit revision (lib/live/revisions.ts). No content: kind, ID and a counter. */
export const liveRevisions = pgTable('live_revisions', {
  kind: text('kind').notNull(),
  id: uuid('id').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull().default(1),
}, table => [primaryKey({ columns: [table.kind, table.id] })])

/**
 * Drive: a person's or a project's file tree, addressed by content
 * (drizzle/20261111000100_drive_volume.sql, lib/drive/store.ts).
 *
 * `driveScope` is deliberately not `workspace`: workspace already means the
 * tenant, and a volume's scope is a layer of Drive, not a tenant.
 */
export const DRIVE_SCOPES = ['user', 'project', 'project-user', 'team-workspace'] as const

export type DriveScope = (typeof DRIVE_SCOPES)[number]

export const driveVolumes = pgTable('drive_volumes', {
  id: text('id').primaryKey(),
  driveScope: text('driveScope').$type<DriveScope>().notNull(),
  scopeId: text('scopeId').notNull(),
  /** The person inside a `project-user` volume; null for every other scope. */
  scopeUserId: text('scopeUserId'),
  ownerId: text('ownerId').notNull(),
  workspaceId: uuid('workspaceId'),
  name: text('name').notNull(),
  archivedAt: timestamp('archivedAt', { withTimezone: true }),
  /** The two head pointers, moved together so a digest always names its version. */
  headVersionId: text('headVersionId').notNull(),
  headDigest: text('headDigest').notNull(),
  entryCount: integer('entryCount').notNull().default(0),
  totalBytes: bigint('totalBytes', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  // The SQL migration owns the NULLS NOT DISTINCT name index across tenant and storage scopes.
  index('drive_volumes_owner_idx').on(table.ownerId, table.updatedAt.desc()),
  index('drive_volumes_scope_idx').on(table.driveScope, table.scopeId, table.updatedAt.desc()),
])

/** Content by digest, deduplicated within one owner and never across owners (lib/drive/blobs.ts). */
export const driveBlobs = pgTable('drive_blobs', {
  workspaceId: uuid('workspaceId'),
  projectId: uuid('projectId'),
  ownerId: text('ownerId').notNull(),
  sha256: text('sha256').notNull(),
  sizeBytes: integer('sizeBytes').notNull(),
  /** Object key in the bucket, or the bytes themselves where none is configured. */
  storageKey: text('storageKey'),
  inlineContent: bytea('inlineContent'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.ownerId, table.sha256] }),
  uniqueIndex('drive_blobs_storage_key').on(table.storageKey).where(sql`"storageKey" IS NOT NULL`),
])

/** The head tree, one row per path, for a manifest read that needs no jsonb decode. */
export const driveVolumeEntries = pgTable('drive_volume_entries', {
  volumeId: text('volumeId').notNull().references(() => driveVolumes.id, { onDelete: 'cascade' }),
  // Older rows resolve their first observed change from the immutable version history.
  changedAt: timestamp('changedAt', { withTimezone: true }).defaultNow(),
  /** Repeated from the volume, so a put can prove the blob is this owner's. */
  ownerId: text('ownerId').notNull(),
  path: text('path').notNull(),
  /** 420 = 0o644, 493 = 0o755. */
  mode: integer('mode').notNull(),
  sizeBytes: integer('sizeBytes').notNull(),
  sha256: text('sha256').notNull(),
}, table => [
  primaryKey({ columns: [table.volumeId, table.path] }),
  index('drive_volume_entries_blob_idx').on(table.sha256),
])

/** A signed-in pointer to one current Drive file. Readers still require the original Drive ACL. */
export const driveFileLinks = pgTable('drive_file_links', {
  id: uuid('id').primaryKey(),
  volumeId: text('volumeId').notNull(),
  path: text('path').notNull(),
  createdBy: text('createdBy').notNull().references(() => users.id, { onDelete: 'cascade' }),
  visibility: text('visibility').$type<'private' | 'org'>().notNull().default('private'),
  createdAt: timestamp('createdAt', { withTimezone: true }).defaultNow(),
}, table => [
  foreignKey({ columns: [table.volumeId, table.path], foreignColumns: [driveVolumeEntries.volumeId, driveVolumeEntries.path] }).onDelete('cascade'),
  unique().on(table.volumeId, table.path, table.createdBy),
  check('drive_file_links_visibility_check', sql`${table.visibility} IN ('private', 'org')`),
  index('drive_file_links_creator_idx').on(table.createdBy),
])

/** An immutable version, with the `threadId` and `authorName` a history reads. */
export const driveVolumeVersions = pgTable('drive_volume_versions', {
  id: text('id').primaryKey(),
  volumeId: text('volumeId').notNull().references(() => driveVolumes.id, { onDelete: 'cascade' }),
  ownerId: text('ownerId').notNull(),
  seq: integer('seq').notNull(),
  kind: text('kind').$type<'autosave' | 'checkpoint' | 'restore'>().notNull(),
  fileCount: integer('fileCount').notNull(),
  totalBytes: bigint('totalBytes', { mode: 'number' }).notNull(),
  digest: text('digest').notNull(),
  manifest: jsonb('manifest').$type<import('../../drive/contract').DriveManifestEntry[]>().notNull(),
  threadId: text('threadId'),
  threadTitle: text('threadTitle'),
  authorName: text('authorName').notNull(),
  restoredFromVersionId: text('restoredFromVersionId'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('drive_volume_versions_seq_key').on(table.volumeId, table.seq),
  index('drive_volume_versions_volume_created_idx').on(table.volumeId, table.createdAt.desc(), table.id.desc()),
  index('drive_volume_versions_owner_idx').on(table.ownerId, table.createdAt.desc()),
])

/** One receipt per applied mutation, so a retry lands once (lib/drive/store.ts). */
export const driveMutations = pgTable('drive_mutations', {
  volumeId: text('volumeId').notNull().references(() => driveVolumes.id, { onDelete: 'cascade' }),
  mutationId: text('mutationId').notNull(),
  requestDigest: text('requestDigest').notNull(),
  versionId: text('versionId').notNull(),
  expectedDigest: text('expectedDigest'),
  resultDigest: text('resultDigest').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.volumeId, table.mutationId] }),
  index('drive_mutations_version_idx').on(table.versionId),
])
