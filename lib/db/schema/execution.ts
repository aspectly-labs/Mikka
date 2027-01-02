import type { WorkerDefinitionSnapshot } from '../../agent-kit/worker'
import { pgTable, text, uuid, varchar, jsonb, integer, timestamp, primaryKey, index, uniqueIndex, boolean, check, type AnyPgColumn } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import type { HarnessInfo } from '@mikka/protocol/harness'
import type { RunFailure } from '@mikka/protocol/run-failure'
import type { DaemonUpdateFailure, SetupRecipe, NativeQuestion, NativeAnswer, RunInputBlock } from '@mikka/protocol/device'
import type { RunOrigin, RunOriginRef } from '@/lib/run-origin'
import { bytea } from './types.ts'
import { bots, issues, users } from './core.ts'

// --- Devices, agents and runs ---------------------------------------------
//
// The daemon owns detection and execution; the server stores what it reports.
// `devices.harnesses` is exactly the daemon's `HarnessInfo[]` from its latest
// report, so the UI never guesses what a machine has installed.

/** Harnesses this app drives. Cursor and mock stay out until we support them. */
export const SUPPORTED_HARNESSES = ['claude_code', 'codex', 'cursor'] as const

export type SupportedHarness = (typeof SUPPORTED_HARNESSES)[number]

export const devices = pgTable('devices', {
  id: uuid('id').primaryKey(), ownerId: text('ownerId').notNull(),
  name: text('name').notNull(), hostname: text('hostname'),
  description: varchar('description', { length: 500 }),
  kind: text('kind').$type<'local' | 'cloud'>().notNull().default('local'),
  deviceType: text('deviceType').$type<'laptop' | 'server'>().notNull().default('laptop'),
  platform: text('platform'), arch: text('arch'),
  daemonVersion: text('daemonVersion'), protocolVersion: integer('protocolVersion'),
  /** The daemon's last failed automatic update (codes only); null after a success. */
  updateFailure: jsonb('updateFailure').$type<DaemonUpdateFailure | null>(),
  harnesses: jsonb('harnesses').$type<HarnessInfo[]>().notNull().default([]),
  computerUse: jsonb('computerUse').$type<{ installed: boolean; version: string | null }>().notNull().default({ installed: false, version: null }),
  /** Off: the device stays registered but the orchestrator gives it no runs. */
  enabled: boolean('enabled').notNull().default(true),
  /** Off: runs on this device receive no local or cloud desktop computer-use grant (binary allow/deny). */
  computerUseEnabled: boolean('computerUseEnabled').notNull().default(true),
  /** Retired 「允许自动调度」 (decision 2026-11-02-1400 merged it into enabled, 参与调度); kept for old rows, no longer read. */
  autoSchedule: boolean('autoSchedule'),
  /** The person renamed it; a daemon re-register keeps this name. */
  nameLocked: boolean('nameLocked').notNull().default(false),
  /** Removed from settings: a tombstone that keeps run history (lib/device-removal.ts). */
  removedAt: timestamp('removedAt', { withTimezone: true }),
  maxConcurrentRuns: integer('maxConcurrentRuns').notNull().default(3),
  /** Last time the device was heard from, shown to people ("last seen"); not presence. */
  lastSeenAt: timestamp('lastSeenAt', { withTimezone: true }),
  /**
   * The device session (decision 2026-11-17-2215): the gateway socket that
   * opened last, and when it closed. Online while opened and not closed since
   * (`isDeviceOnline`, `deviceSessionOpenSql` in lib/device-presence.ts); written only by lib/device-session.ts.
   */
  sessionOpenedAt: timestamp('sessionOpenedAt', { withTimezone: true }),
  sessionClosedAt: timestamp('sessionClosedAt', { withTimezone: true }),
  sessionSocketId: text('sessionSocketId'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('devices_owner_idx').on(table.ownerId)])

/** Better Auth 1.7.12 owns the device authorization lifecycle. */
export const deviceCodes = pgTable('deviceCode', {
  id: text('id').primaryKey(), deviceCode: text('deviceCode').notNull(),
  userCode: text('userCode').notNull(), userId: text('userId'),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  status: text('status').notNull(),
  lastPolledAt: timestamp('lastPolledAt', { withTimezone: true }),
  pollingInterval: integer('pollingInterval'), clientId: text('clientId'), scope: text('scope'),
  /** What the daemon asking to connect reports about itself, shown on /device before 允许 (lib/daemon-authorization.ts). */
  deviceName: text('deviceName'), devicePlatform: text('devicePlatform'), deviceArch: text('deviceArch'), clientVersion: text('clientVersion'),
}, table => [uniqueIndex('device_code_key').on(table.deviceCode), uniqueIndex('device_user_code_key').on(table.userCode)])

/** A daemon credential. Only the SHA-256 hash is stored. */
export const deviceTokens = pgTable('device_tokens', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  name: text('name').notNull().default(''),
  tokenHash: text('tokenHash').notNull(),
  boundDeviceId: uuid('boundDeviceId').references(() => devices.id, { onDelete: 'cascade' }),
  boundWorkspaceId: uuid('boundWorkspaceId'),
  expiresAt: timestamp('expiresAt', { withTimezone: true }),
  lastUsedAt: timestamp('lastUsedAt', { withTimezone: true }),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  revokedBy: text('revokedBy'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('device_tokens_hash_key').on(table.tokenHash), index('device_tokens_user_idx').on(table.userId)])

/** Which daemon credential has acted as which device; removing the device revokes these. */
export const deviceTokenDevices = pgTable('device_token_devices', {
  tokenId: uuid('tokenId').notNull().references(() => deviceTokens.id, { onDelete: 'cascade' }),
  deviceId: uuid('deviceId').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.tokenId, table.deviceId] }), index('device_token_devices_device_idx').on(table.deviceId)])

/** A git repo on a device that agents may work in. */
export const deviceRepos = pgTable('device_repos', {
  id: uuid('id').primaryKey(), deviceId: uuid('deviceId').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(), repoPath: text('repoPath').notNull(), remoteUrl: text('remoteUrl'),
  localPath: text('localPath'),
  baseBranch: text('baseBranch'), verifyCommand: text('verifyCommand'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('device_repos_key').on(table.deviceId, table.repoPath)])

/** Owner-reviewed settings follow a repository across computers and transports. */
export const repositorySettings = pgTable('repository_settings', {
  userId: text('userId').notNull(), remoteKey: text('remoteKey').notNull(),
  verifyCommand: text('verifyCommand'), setup: jsonb('setup').$type<SetupRecipe | null>(),
  networkAllow: jsonb('networkAllow').$type<string[] | null>(),
  push: jsonb('push').$type<import('@/lib/run-publication-policy').RepositoryPushApproval | null>(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.userId, table.remoteKey] })])

/** A named role run by one harness on one device. */
export const agents = pgTable('agents', {
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  harness: text('harness').$type<SupportedHarness>().notNull(),
  name: text('name').notNull(), description: text('description').notNull().default(''),
  instructions: text('instructions').notNull().default(''),
  deviceId: uuid('deviceId').references(() => devices.id, { onDelete: 'set null' }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('agents_user_name_key').on(table.userId, sql`lower(${table.name})`), index('agents_device_idx').on(table.deviceId)])

export const RUN_STATUSES = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing', 'succeeded', 'stopped', 'failed', 'cancelled'] as const

export type RunStatus = (typeof RUN_STATUSES)[number]

/** How an ended run came out (lib/run-outcome.ts). */
export const THREAD_KINDS = ['work', 'bot_home'] as const

export type ThreadKind = (typeof THREAD_KINDS)[number]

/**
 * First-class Thread entity (ADR 2026-12-06-1325-product-architecture-subtraction.md).
 * Owns internal execution runs (`agent_runs.thread_id`). A standard Bot's threads share its
 * immutable `environment_id`; standalone work threads have `bot_id = null` and an immutable
 * `environment_id` (or `null` for non-repo work). `bot_home` is unique per Bot and non-reparentable.
 */
export const threads = pgTable('threads', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  ownerId: text('owner_id').references(() => users.id, { onDelete: 'set null' }),
  kind: text('kind').$type<ThreadKind>().notNull().default('work'),
  botId: uuid('bot_id').references(() => bots.id, { onDelete: 'set null' }),
  /** Immutable once created. References workspace_environments.id in the workspace DB (no cross-DB FK). */
  environmentId: uuid('environment_id'),
  /** Optional linked Task (Thread-first: null for task-free threads). */
  issueId: uuid('issue_id').references(() => issues.id, { onDelete: 'set null' }),
  title: text('title'),
  pinnedAt: timestamp('pinned_at', { withTimezone: true }),
  hiddenAt: timestamp('hidden_at', { withTimezone: true }),
  restoredAt: timestamp('restored_at', { withTimezone: true }),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check('threads_kind_check', sql`${table.kind} IN ('work', 'bot_home')`),
  check('threads_bot_home_requires_bot_check', sql`${table.kind} <> 'bot_home' OR ${table.botId} IS NOT NULL`),
  uniqueIndex('threads_bot_home_unique_idx').on(table.botId).where(sql`${table.kind} = 'bot_home'`),
  index('threads_workspace_updated_idx').on(table.workspaceId, table.archivedAt, table.updatedAt.desc(), table.id),
  index('threads_workspace_bot_idx').on(table.workspaceId, table.botId).where(sql`${table.botId} IS NOT NULL`),
  index('threads_workspace_issue_idx').on(table.workspaceId, table.issueId).where(sql`${table.issueId} IS NOT NULL`),
])

export const RUN_OUTCOMES = ['done', 'blocked', 'needs_input', 'failed', 'idle'] as const

export type RunOutcome = (typeof RUN_OUTCOMES)[number]

/** One execution of one agent. The daemon claims it, runs it and reports back. */
export const agentRuns = pgTable('agent_runs', {
  /** Immutable execution provenance; old rows remain unrecorded. */
  agentDefinition: jsonb('agentDefinition').$type<WorkerDefinitionSnapshot | null>(),
  // Live SDK requests on this run only. Dropped as their native callbacks settle.
  inputRequests: jsonb('input_requests').$type<Record<string, { request: NativeQuestion; answer?: NativeAnswer }>>(),
  id: uuid('id').primaryKey(), userId: text('userId').notNull(),
  /** Immutable thread tenant, retained if a Bot/provenance link is removed. */
  workspaceId: uuid('workspaceId'),
  /** Owning first-class Thread (ADR 2026-12-06-1325); nullable while historical runs backfill. */
  threadId: uuid('thread_id').references(() => threads.id, { onDelete: 'set null' }),
  issueId: uuid('issueId').references(() => issues.id, { onDelete: 'set null' }),
  agentId: uuid('agentId').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  /** The bot that started this thread, the Coordinator included; null for an MCP client's run. */
  botId: uuid('botId').references(() => bots.id, { onDelete: 'set null' }),
  deviceId: uuid('deviceId').references(() => devices.id, { onDelete: 'set null' }),
  deviceRepoId: uuid('deviceRepoId').references(() => deviceRepos.id, { onDelete: 'set null' }),
  /** Authenticated daemon token that claimed this run; unknown for old runs. */
  deviceTokenId: uuid('deviceTokenId'),
  machineAuthority: boolean('machineAuthority').notNull().default(false),
  status: text('status').$type<RunStatus>().notNull().default('queued'),
  pauseReason: text('pauseReason').$type<'human_control' | 'quota_exhausted' | null>(),
  /** A run paused on `quota_exhausted`: when the CLI said the subscription's quota resets; null when it gave no time. */
  quotaResetsAt: timestamp('quotaResetsAt', { withTimezone: true }),
  resumeStatus: text('resumeStatus').$type<RunStatus | null>(),
  kind: text('kind').notNull().default('implement'),
  prompt: text('prompt').notNull().default(''),
  /** Where the task the thread shows sits in `prompt`, in code points (lib/thread-prompt.ts); null shows the whole prompt. */
  promptTaskStart: integer('promptTaskStart'), promptTaskLength: integer('promptTaskLength'),
  /** Caller-supplied retry identity, scoped to userId. Null for older dispatchers. */
  dispatchKey: text('dispatchKey'),
  /** Hash of the original dispatch parameters; rejects reuse for different work. */
  dispatchFingerprint: text('dispatchFingerprint'),
  baseBranch: text('baseBranch'),
  sessionId: text('sessionId'), worktreePath: text('worktreePath'),
  observedModel: varchar('observedModel', { length: 500 }),
  stopReason: text('stopReason'), error: text('error'),
  failureDetails: jsonb('failureDetails').$type<RunFailure | null>(),
  report: jsonb('report').$type<Record<string, unknown> | null>(),
  /** The opening of the agent's last reply (240 characters), written as its text arrives; the right column's row shows it. */
  lastReply: text('lastReply'),
  /** The text part (chunk id) lastReply comes from: more text for it appends, another part replaces it. */
  lastReplyPart: text('lastReplyPart'),
  lastReplyAt: timestamp('lastReplyAt', { withTimezone: true }),
  /** How the run came out once it ended (lib/run-outcome.ts); null until judged. The right column groups by it. */
  outcome: text('outcome').$type<RunOutcome | null>(),
  /** Who judged the outcome: the decision model (`decision`). */
  outcomeDecidedBy: text('outcomeDecidedBy').$type<'decision' | null>(),
  /** The judge's one-line reason, for review. */
  outcomeReason: text('outcomeReason'),
  /** When it was judged, or last asked without an answer (asked again an hour later). */
  outcomeAt: timestamp('outcomeAt', { withTimezone: true }),
  /** Where the run was dispatched from: 'mcp' for an MCP client, null for the app (the Coordinator, a bot or a task). */
  source: text('source').$type<'mcp' | null>(),
  /** Evidence-only entry provenance (lib/run-origin.ts). Null on legacy rows: unknown, never inferred as 'web'. */
  origin: text('origin').$type<RunOrigin | null>(),
  /** Opaque entry identifiers for `origin`. Evidence-only (lib/captures/store.ts): never projected into lists, chat, events, logs or analytics. */
  originRef: jsonb('originRef').$type<RunOriginRef | null>(),
  questionContinuation: jsonb('questionContinuation').$type<{questionId:string; originRunId:string; originSessionId:string; followUp:string; followUpContext:RunInputBlock[]; requireSessionResume:true; requiredSandboxId?:string} | null>(),
  leaseExpiresAt: timestamp('leaseExpiresAt', { withTimezone: true }),
  /** 1 for the first run; a retry after the device went offline counts up (lib/run-retry.ts). */
  attempt: integer('attempt').notNull().default(1),
  /** Times a claim gave this run back to the queue because something it read changed before the claim response (lib/computer/claim.ts requeueLocalClaim). */
  claimRequeues: integer('claimRequeues').notNull().default(0),
  /** The run this one retries, when its device went offline. */
  retryOf: uuid('retryOf').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
  /** The run of the same thread this one goes on from: a dispatch to a task whose thread had ended (lib/thread-dispatch.ts). */
  continuesRunId: uuid('continuesRunId').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
  /**
   * The conversation's own short title (decision 2026-11-13-1405), the same on every run of its chain; null until one
   * is written. `titleSource` says who wrote it: a 'manual' title is the person's and is never overwritten.
   */
  title: varchar('title', { length: 60 }), titleSource: text('titleSource').$type<'generated' | 'manual'>(),
  /** On the canonical chain root, shared by all attempts. */
  conversationArchivedAt: timestamp('conversationArchivedAt', { withTimezone: true }),
  conversationRestoredAt: timestamp('conversationRestoredAt', { withTimezone: true }),
  conversationPinnedAt: timestamp('conversationPinnedAt', { withTimezone: true }),
  /** The owner's native Codex Plan selection on this thread's canonical root. */
  codexPlanEnabled: boolean('codexPlanEnabled').notNull().default(false),
  /** On a thread's root run: the root of the thread that replaced it, when the person explicitly asked for a new one. */
  threadReplacedBy: uuid('threadReplacedBy').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
  /** The thread this one descends from (#2936); `threadRelation` names the link: fork, side or subagent. Shared with F. */
  parentRunId: uuid('parentRunId').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
  threadRelation: text('threadRelation').$type<'fork' | 'side' | 'subagent' | null>(),
  /** The message a fork or side thread starts from; FK lives in the migration (forward reference). */
  sourceMessageId: uuid('sourceMessageId'),
  /** The thread's own labels, kept on the chain's root run (#2936). */
  tags: jsonb('tags').$type<string[] | null>(),
  /** The thread's optional folder name, kept on the chain's root run (#3333). */
  folder: text('folder'),
  /** Soft delete: hidden from every list for 30 days, restorable inside them (#2936). */
  deletedAt: timestamp('deletedAt', { withTimezone: true }), deletedBy: text('deletedBy'),
  /** Sub-agent card fields (F #2939): the child's display name, its mark and the parent's one-line brief. */
  name: varchar('name', { length: 120 }),
  profile: jsonb('profile').$type<{ icon: string; color: string } | null>(),
  brief: text('brief'),
  stopRequestedAt: timestamp('stopRequestedAt', { withTimezone: true }),
  /** Set with an explicit owner-scoped cancel request, never inferred from a policy or lease stop. */
  explicitStopRequested: boolean('explicitStopRequested').notNull().default(false),
  startedAt: timestamp('startedAt', { withTimezone: true }),
  finishedAt: timestamp('finishedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('agent_runs_device_status_idx').on(table.deviceId, table.status), index('agent_runs_issue_idx').on(table.issueId, table.createdAt), index('agent_runs_bot_created_idx').on(table.botId, table.createdAt.desc()).where(sql`${table.botId} is not null`), uniqueIndex('agent_runs_user_dispatch_key').on(table.userId, table.dispatchKey).where(sql`${table.dispatchKey} is not null`), index('agent_runs_retry_of_idx').on(table.retryOf).where(sql`${table.retryOf} is not null`), index('agent_runs_continues_run_idx').on(table.continuesRunId).where(sql`${table.continuesRunId} is not null`), index('agent_runs_parent_idx').on(table.parentRunId).where(sql`${table.parentRunId} is not null`), index('agent_runs_status_lease_idx').on(table.status, table.leaseExpiresAt)])

/** Confirmed VM running intervals; mutable thread-machine custody is separate. */
export const threadMachineSessions = pgTable('thread_machine_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  ownerId: text('ownerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspaceId').notNull(), botId: uuid('botId'), sandboxId: text('sandboxId').notNull(),
  startedAt: timestamp('startedAt', { withTimezone: true }).notNull(),
  endedAt: timestamp('endedAt', { withTimezone: true }),
  reason: text('reason').$type<'paused' | 'retired' | 'provider_missing' | 'transferred' | 'replaced' | 'scope_changed'>(),
  source: text('source').$type<'running_since' | 'observed' | 'running_since_backfill'>().notNull(),
}, table => [
  uniqueIndex('thread_machine_sessions_open_run').on(table.runId).where(sql`${table.endedAt} IS NULL`),
  index('thread_machine_sessions_scope_run').on(table.ownerId, table.workspaceId, table.runId, table.startedAt, table.id),
  check('thread_machine_sessions_reason_check', sql`${table.reason} IN ('paused','retired','provider_missing','transferred','replaced','scope_changed')`),
  check('thread_machine_sessions_source_check', sql`${table.source} IN ('running_since','observed','running_since_backfill')`),
  check('thread_machine_sessions_check', sql`${table.endedAt} IS NULL OR ${table.endedAt}>=${table.startedAt}`),
  check('thread_machine_sessions_check1', sql`(${table.endedAt} IS NULL)=(${table.reason} IS NULL)`),
])

/** Server-issued publication assignment and durable completion receipt (ADR 0024). */
export const runPublications = pgTable('run_publications', {
  runId: uuid('runId').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  /** Historical actor, as on agent_runs; deleting an account cannot erase a kept task's publication receipt. */
  userId: text('userId').notNull(),
  /** Frozen publication subject; live Task access is derived from the Run/Thread. */
  issueId: uuid('issueId').notNull(),
  scopeVersion: integer('scopeVersion'), issueTitle: text('issueTitle'),
  remoteUrl: text('remoteUrl').notNull(), remoteKey: text('remoteKey').notNull(),
  identifier: text('identifier'), branch: text('branch'), baseBranch: text('baseBranch'),
  titlePrefix: text('titlePrefix').notNull().default(''),
  autoMerge: boolean('autoMerge').notNull().default(false),
  defaultDraft: boolean('defaultDraft').notNull().default(false),
  autoMergeRequestedAt: timestamp('autoMergeRequestedAt', { withTimezone: true }),
  pushApproved: boolean('pushApproved').notNull().default(false),
  status: text('status').$type<'assigned' | 'pending' | 'processing' | 'awaiting_approval' | 'published' | 'blocked' | 'skipped'>().notNull().default('assigned'),
  workflowRunId: text('workflowRunId'), leaseToken: uuid('leaseToken'), leaseExpiresAt: timestamp('leaseExpiresAt', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  pullRequest: jsonb('pullRequest').$type<import('../../run-publication-result').PublishedPullRequest | null>(),
  errorCode: text('errorCode'),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('run_publications_issue_repo_idx').on(table.issueId, table.remoteKey), index('run_publications_pending_idx').on(table.status, table.leaseExpiresAt)])

/** The run's event stream, one row per chunk; `seq` dedupes re-sent batches. */
export const runChunks = pgTable('run_chunks', {
  id: uuid('id').primaryKey(), runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(), chunk: jsonb('chunk').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('run_chunks_run_seq_key').on(table.runId, table.seq)])

/** Latest native Goal receipt, read only through an authorized run and session. */
export const runGoalProgress = pgTable('run_goal_progress', {
  runId: uuid('run_id').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  data: jsonb('data').$type<import('@mikka/protocol/run').CodexGoalProgress>().notNull(),
  pauseRequestedAt: timestamp('pause_requested_at', { withTimezone: true }),
})

/**
 * The latest work in progress of a run, saved by the daemon so another
 * machine can take the run over (lib/run-leases.ts). `patch` is a gzipped
 * `git diff --binary` against `baseCommit`.
 */
export const runCheckpoints = pgTable('run_checkpoints', {
  runId: uuid('runId').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(), baseCommit: text('baseCommit').notNull(),
  patch: bytea('patch').notNull(), files: integer('files').notNull(),
  turnPatch: bytea('turnPatch'),
  turnSummary: jsonb('turnSummary').$type<import('../../thread-turn-patch').TurnSummary>(),
  unavailableReason: text('unavailableReason').$type<'too_large' | null>(),
  takenAt: timestamp('takenAt', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * A token the agent inside one run uses for the worker tools of the MCP
 * server. Handed to the daemon with the claim; good only while the run is
 * live. Only the SHA-256 hash is stored.
 */
export const runTokens = pgTable('run_tokens', {
  id: uuid('id').primaryKey(), runId: uuid('runId').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull(), tokenHash: text('tokenHash').notNull(),
  expiresAt: timestamp('expiresAt', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revokedAt', { withTimezone: true }),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('run_tokens_hash_key').on(table.tokenHash), index('run_tokens_run_idx').on(table.runId)])
