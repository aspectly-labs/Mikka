import { pristineNativeThreadPlaceholderSql } from '../computer/queued-thread-placeholder'

type RunAlias = 'r' | 'live'

/** Fresh, exact tenant and human-approval proof, independent of native custody. */
export function currentApprovedCloudQueueSql(r: RunAlias) {
  return `EXISTS (
    SELECT 1 FROM factory_attempts a
    JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
      AND approval."sourceEventId"=t."sourceEventId" AND approval.result->'binding'->>'attemptId'=a.id::text
      AND approval.revision<t.revision AND approval.result->>'stage'='implement'
      AND approval.result->'binding'->>'taskId'=t.id::text AND approval.result->'binding'->>'issueId'=t."issueId"::text
    JOIN issues i ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
    WHERE a."runId"=${r}.id AND t."userId"=${r}."userId" AND t."workspaceId"=${r}."workspaceId" AND t."issueId"=${r}."issueId"
      AND t.route->'flowVersion'='2'::jsonb AND t.stage='execute' AND t.status='running'
      AND a.stage='execute' AND a.status='running' AND a."sessionId" IS NULL AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND i.status NOT IN ('done','canceled','duplicate')
      AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL
  )`
}

function pristineNativeCloudQueueSql(r: RunAlias) {
  return `EXISTS (
    SELECT 1 FROM computer_run_bindings b JOIN thread_machines m ON m."runId"=b."runId"
      AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=${r}.id AND b."ownerId"=${r}."userId" AND b."workspaceId"=${r}."workspaceId"
      AND (${pristineNativeThreadPlaceholderSql})
  )`
}

/** The first executor from a persisted approval, not a retry or a Run with native custody. */
export function approvedEmptyCloudQueueSql(r: RunAlias) {
  return `${r}.kind='implement' AND ${r}.status='queued' AND ${r}."stopRequestedAt" IS NULL
    AND ${r}."explicitStopRequested" IS FALSE AND ${r}."startedAt" IS NULL
    AND ${r}."finishedAt" IS NULL AND ${r}."leaseExpiresAt" IS NULL
    AND ${r}."sessionId" IS NULL AND ${r}."deviceTokenId" IS NULL AND ${r}."worktreePath" IS NULL
    AND ${r}."retryOf" IS NULL AND ${r}."continuesRunId" IS NULL AND ${r}."questionContinuation" IS NULL
    AND ${r}."agentDefinition"#>>'{taskMachine,provider}' IS DISTINCT FROM 'cloudflare'
    AND ${currentApprovedCloudQueueSql(r)} AND ${pristineNativeCloudQueueSql(r)}`
}

export function hiddenApprovedEmptyCloudQueueSql(r: RunAlias) {
  return `${r}."deletedAt" IS NOT NULL AND (${approvedEmptyCloudQueueSql(r)})`
}
