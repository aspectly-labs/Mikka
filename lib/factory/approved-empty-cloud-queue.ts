import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { issues } from '../db/schema'
import { taskDeletedAt } from '../task-deletion'
import { pristineNativeThreadPlaceholderSql } from '../computer/queued-thread-placeholder'

type RunAlias = 'r' | 'live'

type ApprovalScope = 'current' | 'original'

const currentIssue = new PgDialect().sqlToQuery(sql`JOIN ${issues} i
  ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
  AND i.status NOT IN ('done','canceled','duplicate') AND ${taskDeletedAt(sql.raw('i.content'))} IS NULL`).sql

function approvedCloudQueueReceiptSql(r: RunAlias, scope: ApprovalScope) {
  const current = scope === 'current'
  return `EXISTS (
    SELECT 1 FROM factory_attempts a
    JOIN factory_tasks t ON t.id=a."taskId"
    JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
      AND approval."sourceEventId"::text=a.output->>'requestEpoch' AND approval.result->'binding'->>'attemptId'=a.id::text
      AND approval.result->>'stage'='implement' AND approval.result->'binding'->>'taskId'=t.id::text
      AND approval.result->'binding'->>'issueId'=t."issueId"::text
    ${current ? currentIssue : ''}
    WHERE a."runId"=${r}.id AND a.stage='execute' AND t."userId"=${r}."userId" AND t."workspaceId"=${r}."workspaceId" AND t."issueId"=${r}."issueId"
    ${current ? `AND t."attemptId"=a.id AND t."sourceEventId"=approval."sourceEventId" AND approval.revision<t.revision
      AND t.route->'flowVersion'='2'::jsonb AND t.stage='execute' AND t.status='running'
      AND a.status='running' AND a."sessionId" IS NULL` : ''}
  )`
}

/** Current execution authority, not inferred from a historical approval. */
export function currentApprovedCloudQueueSql(r: RunAlias) {
  return approvedCloudQueueReceiptSql(r, 'current')
}

/** Identify the original attempt without granting it current execution authority. */
export function originalApprovedCloudQueueSql(r: RunAlias) {
  return approvedCloudQueueReceiptSql(r, 'original')
}

function pristineNativeCloudQueueSql(r: RunAlias) {
  return `EXISTS (
    SELECT 1 FROM computer_run_bindings b JOIN thread_machines m ON m."runId"=b."runId"
      AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=${r}.id AND b."ownerId"=${r}."userId" AND b."workspaceId"=${r}."workspaceId"
      AND (${pristineNativeThreadPlaceholderSql})
  )`
}

function approvedUnstartedCloudRunSql(r: RunAlias, scope: ApprovalScope) {
  return `${r}.kind='implement' AND ${r}.status='queued'
    AND ${r}."explicitStopRequested" IS FALSE AND ${r}."startedAt" IS NULL
    AND ${r}."finishedAt" IS NULL AND ${r}."leaseExpiresAt" IS NULL
    AND ${r}."sessionId" IS NULL AND ${r}."deviceTokenId" IS NULL AND ${r}."worktreePath" IS NULL
    AND ${r}."retryOf" IS NULL AND ${r}."continuesRunId" IS NULL AND ${r}."questionContinuation" IS NULL
    AND ${r}."agentDefinition"#>>'{taskMachine,provider}' IS DISTINCT FROM 'cloudflare'
    AND ${approvedCloudQueueReceiptSql(r, scope)}`
}

/** The first executor from a persisted approval, not a retry or a Run with native custody. */
export function approvedEmptyCloudQueueSql(r: RunAlias, scope: ApprovalScope = 'current') {
  return `${r}."stopRequestedAt" IS NULL AND ${approvedUnstartedCloudRunSql(r, scope)} AND ${pristineNativeCloudQueueSql(r)}`
}

/** Only the owner epoch transaction can settle its already-fenced hidden Run.
 * The caller's UPDATE must still prove that the exact machine has no custody. */
export function supersededHiddenApprovedQueueSql(r: RunAlias) {
  return `${r}."deletedAt" IS NOT NULL AND ${r}."stopRequestedAt" IS NOT NULL AND ${approvedUnstartedCloudRunSql(r, 'original')}`
}

export function hiddenApprovedEmptyCloudQueueSql(r: RunAlias) {
  // A revoked issue cannot turn an already-hidden original into a generic queue.
  return `${r}."deletedAt" IS NOT NULL AND (${approvedEmptyCloudQueueSql(r, 'original')})`
}
