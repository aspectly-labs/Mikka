import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { WebhookBatch } from './automation-view'
import { jsonbSafeIntSql } from '../primitives/jsonb-predicates'
import type { Actor, ComposioEventTrigger, Definition, DispatchTask, ScheduledRead } from './contract'
import type { ActiveComposioAccount, ComposioAutomationEvent } from './composio-events'
import type { GitHubAutomationEvent } from './github-events'
import type { LinearAutomationEvent } from './linear-events'
import type { SlackAutomationEvent } from './slack-events'
import { WEBHOOK_BATCH_BYTES, WEBHOOK_BATCH_REQUESTS, type WebhookRequest } from './webhook'
import { ACTION_ERROR_CODES } from '../action-result'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type WorkspaceAccess = { role: 'owner' | 'admin' | 'member'; requireActiveMember?: (userId: string) => Promise<void> }
export type WorkspaceGuard = <T>(ownerId: string, workspaceId: string | null, work: (access: WorkspaceAccess) => Promise<T>) => Promise<T>
export type MessageGuard = (tx: PoolClient, ownerId: string, value: unknown) => Promise<void>
export type IssueReader = (tx: PoolClient, ownerId: string, issueId: string) => Promise<{ id: string; title: string; status: string } | null>
/** A private Foreman turn is never a board task or a link to one. */
export type DispatchResult = { title: string; requestedBy: string } & (
  | { threadId: string; turnRequestId: string; continued?: true; id?: never; eventId?: never }
  | { id: string; status: string; identifier: string | null; eventId: string; threadId?: never }
)
export type DispatchInput = { ownerId: string; workspaceId: string; scheduleId: string; occurrenceId: string; task: DispatchTask; event?: string; source?: 'github' | 'linear' | 'slack' | 'composio' | 'webhook'; single?: true; thread?: string; environmentId?: string; /** Host-derived, never a schedule form field. */ codeReview?: true; /** Host-derived from the trigger or review repository, never a form field. */ repositoryKey?: string }
export type DispatchReadInput = { ownerId: string; workspaceId: string; botId: string; scheduleId: string; occurrenceId: string; task: Extract<Definition['task'], { kind: 'agent_read' }> }
/** What started a run: an external event and the indexes of the triggers that took it, or the webhook requests it batched. */
export type OccurrenceTrigger = { event: GitHubAutomationEvent | LinearAutomationEvent | SlackAutomationEvent | ComposioAutomationEvent; triggers: number[] } | { webhook: { requests: WebhookRequest[] } }
/** One finished run to post: the automation, how it ended, and the task it made or added to. */
export type RunNotice = {
  ownerId: string; workspaceId: string; scheduleId: string; title: string; channel: string; locale: 'zh-CN' | 'en'; status: 'succeeded' | 'failed'
  task: { id: string; identifier: string | null; title: string } | null; error: string | null
  /** Post with the run-as person's name and picture; quiet is one plain line. `ownerId` is that person. */
  postAsRunner?: true; quiet?: true
}
type RunWhenInput = { ownerId: string; workspaceId: string; condition: string; event: string }
/**
 * dispatch_task's two host seams. `check` re-authorizes the creator's request at create, update, resume and every run
 * (403 when it no longer holds). `dispatch` submits once per occurrence through the runner's Factory. `changed` publishes the workspace's schedule list.
 */
export type AutomationSeams = {
  check?: (tx: PoolClient, ownerId: string, workspaceId: string, task: DispatchTask, environmentId?: string) => Promise<void>
  dispatch?: (input: DispatchInput) => Promise<DispatchResult>
  usesForemanRead?: (tx: PoolClient, ownerId: string, workspaceId: string, botId: string) => Promise<boolean>
  dispatchRead?: (input: DispatchReadInput) => Promise<DispatchResult>
  changed?: (tx: PoolClient, workspaceId: string) => Promise<void>
  /** The Linear team IDs the person's own Linear connection can see, or null without one. */
  linearTeams?: (ownerId: string) => Promise<Set<string> | null>
  /** Active enabled Composio connected accounts for the person, or null when Composio/webhook is not configured. */
  composioAccounts?: (ownerId: string) => Promise<readonly ActiveComposioAccount[] | null>
  /** Provision active Composio trigger instances on create/update/resume/restore (never on execute). */
  provisionComposioTriggers?: (ownerId: string, triggers: readonly ComposioEventTrigger[], accounts: readonly ActiveComposioAccount[]) => Promise<void>
  /** Resolve an active Composio trigger instance's config by triggerId, or null when not found/unconfigured. */
  composioTriggerConfig?: (triggerId: string) => Promise<Record<string, unknown> | null>
  /** 运行后发到 Slack: post a finished run to the channel, as the workspace's Slack app. */
  notify?: (input: RunNotice) => Promise<void>
  /** The channel IDs the workspace's Slack installation can see for the person, or null when they are not in it. */
  slackChannels?: (ownerId: string, workspaceId: string) => Promise<Set<string> | null>
  /** Whether the workspace can still use a repository an event trigger names. */
  repository?: (workspaceId: string, repository: string) => Promise<boolean>
  /** Optional pre-transaction GitHub installation cache warm for interactive schedule commands. */
  prepareRepositories?: (ownerId: string, workspaceId: string, repositories: readonly string[], task?: DispatchTask) => Promise<void>
  /** Whether the workspace still has this Environment, not archived. */
  environment?: (workspaceId: string, environmentId: string, ownerId: string) => Promise<boolean>
  /** A schedule cannot steer another person's thread or another Factory. */
  thread?: (ownerId: string, workspaceId: string, threadId: string, task: DispatchTask) => Promise<boolean>
  /** The default chat for an unassigned automation in this workspace, or null without one. */
  chat?: (ownerId: string, workspaceId: string) => Promise<string | null>
  /** A trigger's one-sentence condition against the event: true, false, or null when no answer could be had. */
  runWhen?: (input: RunWhenInput) => Promise<boolean | null>
  /** Whether a workspace setting owns this schedule, so only an administrator may change it. */
  settingsOwned?: (tx: PoolClient, scheduleId: string) => Promise<boolean>
}
export type Schedule = { id: string; owner_id: string; run_as_user_id?: string | null; workspace_id: string | null; bot_id: string | null; visibility: 'owner' | 'workspace'; source_event_id: string; definition: Definition; request_definition: Definition; status: string; deleted?: boolean; status_before_delete?: 'active' | 'paused' | 'completed' | null; version: number; next_at: Date | null; disabled_reason?: string | null }
export type Occurrence = { id: string; schedule_id: string; operation_id: string; event_id: string | null; definition: Definition; version: number; due_at: Date; status: string; attempts: number; lease_token: string | null; lease_until: Date; error: string | null; execution_decision: 'execute' | 'skip'; trigger: OccurrenceTrigger | null; report_next_at: Date; report_attempts: number; started_at: Date | null; created_at: Date }

/** Internal host seam passed from ScheduleStore to decomposed command/ingress helpers. */
export interface StoreHost {
  readonly pool: Pool
  readonly workspace: WorkspaceGuard
  readonly clock: () => Date
  readonly automation: AutomationSeams
  transaction<T>(work: (tx: PoolClient) => Promise<T>, existing?: PoolClient): Promise<T>
  listChanged(tx: PoolClient, workspaceId: string | null): Promise<void>
  conversation(tx: PoolClient, actor: Pick<Actor, 'ownerId' | 'workspaceId' | 'botId'>): Promise<void>
  runner(access: WorkspaceAccess, row: Pick<Schedule, 'owner_id' | 'run_as_user_id'>, def: Definition): Promise<string>
  consented(actor: Actor, access: WorkspaceAccess, row: Pick<Schedule, 'run_as_user_id'>): void
  postAsConsented(actor: Actor, before: Pick<Schedule, 'owner_id' | 'run_as_user_id' | 'definition'>, def: Definition, runner: string): void
  source(tx: PoolClient, actor: Actor, workspaceId: string | null): Promise<void>
  permission(tx: PoolClient, owner: string, botId: string | null, workspaceId: string | null, def: Definition, options?: { provision?: boolean }): Promise<{ id: string; title: string; status: string } | null>
  lockChat(tx: PoolClient, row: Schedule): Promise<void>
  report(tx: PoolClient, row: Schedule, o: Occurrence, status: string, result: unknown, error: string | null, streamId?: string): Promise<void>
  cancelPendingOccurrences(tx: PoolClient, row: Schedule): Promise<void>
  dailyFull(tx: PoolClient, row: Schedule, except?: string): Promise<boolean>
}

// The newest admitted batch supersedes older windows, even after someone closes it early.
export const WEBHOOK_BATCH = `trigger ? 'webhook' AND (${jsonbSafeIntSql(`definition->'webhook'`, 'batchMinutes')}) > 0 AND NOT (status='skipped' AND attempts=0)`
// Canceled historical batches may have already erased their payloads. Their byte count is unknown.
export const WEBHOOK_BODY_BYTES = `(SELECT CASE WHEN count(item->>'body')=count(*)
  THEN COALESCE(sum(octet_length(item->>'body')),0)::int END
  FROM jsonb_array_elements(trigger#>'{webhook,requests}') AS item)`
export const OPEN_WEBHOOK_WINDOW = `FROM schedule_occurrences
  WHERE id=(SELECT id FROM schedule_occurrences WHERE schedule_id=$1 AND version=$2 AND ${WEBHOOK_BATCH}
    ORDER BY due_at DESC,id DESC LIMIT 1)
    AND status='pending' AND attempts=0 AND next_retry_at>statement_timestamp()`
export const COLLECTING_WINDOW = `SELECT id ${OPEN_WEBHOOK_WINDOW}
  AND jsonb_array_length(trigger->'webhook'->'requests')<${WEBHOOK_BATCH_REQUESTS} AND octet_length(trigger::text)<=${WEBHOOK_BATCH_BYTES}`
// Both history and mutation receipts use this allowlist. Sender input and deduplication keys stay in storage.
export const WEBHOOK_BATCH_COLUMNS = `id, schedule_id AS "automationId", created_at, due_at, status AS "runStatus",
  jsonb_array_length(trigger#>'{webhook,requests}') AS "requestCount",
  jsonb_array_length(trigger#>'{webhook,requests}') AS "eventCount",
  trigger#>>'{webhook,requests,0,at}' AS "firstEventAt", trigger#>>'{webhook,requests,-1,at}' AS "lastEventAt",
  COALESCE(${jsonbSafeIntSql(`trigger->'webhook'`, 'byteCount')}, ${WEBHOOK_BODY_BYTES}) AS "byteCount",
  CASE WHEN attempts>0 OR trigger#>>'{webhook,closedBy}'='flush_batch' THEN id END AS "runId",
  CASE WHEN status='failed' THEN error END AS failure,
  '[]'::jsonb AS "group", NULL::int AS "quietPeriodSeconds",
  ${WEBHOOK_BATCH_REQUESTS} AS "maxEvents", (${jsonbSafeIntSql(`definition->'webhook'`, 'batchMinutes')}) * 60 AS "maxWaitSeconds",
  CASE WHEN trigger#>>'{webhook,closedBy}'='flush_batch' THEN (trigger#>>'{webhook,closedAt}')::timestamptz
    ELSE due_at END AS "dispatchAfter",
  COALESCE((trigger#>>'{webhook,closedAt}')::timestamptz, CASE WHEN trigger#>>'{webhook,closedBy}'='cancel_batch' THEN finished_at END) AS "closedAt",
  CASE trigger#>>'{webhook,closedBy}' WHEN 'cancel_batch' THEN 'cancelled' WHEN 'flush_batch' THEN 'manual' END AS reason,
  CASE WHEN status='cancelled' THEN 'cancelled' WHEN id=(${COLLECTING_WINDOW}) THEN 'collecting' ELSE 'queued' END AS status`
// Background recovery also uses scheduler-only codes outside the public action catalogue.
const batchFailureCodes = new Set<string>([...ACTION_ERROR_CODES, 'scheduleRecoveryExhausted', 'scheduleExecutionUnavailable'])
export function publicBatch(record: WebhookBatch): WebhookBatch {
  return record.failure && !batchFailureCodes.has(record.failure) ? { ...record, failure: null } : record
}
// A pending retry may already have dispatched. Collection windows have a separate batch lifecycle.
export const cancellableRun = `status='pending' AND attempts=0 AND lease_token IS NULL AND event_id IS NULL
  AND NOT (COALESCE(trigger ? 'webhook', false) AND COALESCE(${jsonbSafeIntSql(`definition->'webhook'`, 'batchMinutes')},0)>0)`
export const SCHEDULE_LEASE_MS = 5 * 60_000
export const MAX_ATTEMPTS = 3
// The frozen request key is internal; keep the existing tool-response fields.
export const SCHEDULE_COLUMNS = 'id,owner_id,run_as_user_id,workspace_id,bot_id,visibility,source_event_id,request_id,definition,request_definition,status,status_before_delete IS NOT NULL AS deleted,version,next_at,disabled_reason,webhook_key_hash IS NOT NULL AS webhook_key_set,folder,tags,created_at,updated_at'
/** A run that fails one of these lost its creator's authority: the automation is paused with the code as its reason. */
export const AUTHORITY_LOST = new Set(['scheduleStandingTaskUnavailable','scheduleWorkspaceAccessDenied','scheduleOwnerUnavailable','scheduleConversationUnavailable','scheduleBotUnavailable','scheduleRepositoryUnavailable','scheduleLinearUnavailable','scheduleSlackUnavailable','scheduleComposioUnavailable','scheduleDeviceUnavailable','scheduleEnvironmentUnavailable','scheduleThreadUnavailable','scheduleRunAsUnavailable'])
/** Runs that count toward maxRunsPerDay: queued, running and finished, not skipped or cancelled. */
export const COUNTED = "status IN ('pending','running','succeeded','failed')"

/** Each persisted due time of schedule work, as rows of `at` (no parameters). */
export const SCHEDULE_DUE_SQL = `SELECT min(next_at) AS at FROM user_schedules WHERE status='active'
    UNION ALL SELECT min(next_retry_at) FROM schedule_occurrences WHERE status='pending'
    UNION ALL SELECT min(lease_until) FROM schedule_occurrences WHERE status='running'
    UNION ALL SELECT min(report_next_at) FROM schedule_occurrences WHERE status='failed' AND reported_at IS NULL
    UNION ALL SELECT min("snoozedUntil") FROM inbox_snoozes
    UNION ALL SELECT min("snoozedUntil") FROM inbox_conversation_snoozes`
export async function nextScheduleDue(executor: Pick<Pool, 'query'>): Promise<number | null> {
  const { rows } = await executor.query<{ at: string | null }>(`SELECT ceil(extract(epoch FROM min(at))*1000)::bigint::text AS at FROM (${SCHEDULE_DUE_SQL}) due`)
  return rows[0]?.at == null ? null : Number(rows[0].at)
}

export function scheduledInbox(row: Occurrence | undefined, now: Date): { eventId: string; scope: ScheduledRead | null } | null {
  if (!row?.event_id) return null
  if (row.status !== 'running' || !row.lease_token || row.lease_until <= now) return { eventId: row.event_id, scope: null }
  return { eventId: row.event_id, scope: { occurrenceId: row.id, leaseToken: row.lease_token, allowedActions: row.definition.task.kind === 'agent_read' ? row.definition.task.allowedActions : [], prompt: row.definition.task.kind === 'agent_read' ? row.definition.task.prompt : '' } }
}

/** A run_now request's occurrence identity: stable for one schedule and request, never a client-chosen ID. */
export function scheduleOperationId(scheduleId: string, requestId: string) {
  const hex = createHash('sha256').update(`schedule-run-now:${scheduleId}:${requestId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function scheduleView(row: Schedule) {
  const { id, owner_id, workspace_id, bot_id, visibility, source_event_id, definition, request_definition, status, version, next_at } = row
  return { id, owner_id, workspace_id, bot_id, visibility, source_event_id, definition, request_definition, status, version, next_at }
}
