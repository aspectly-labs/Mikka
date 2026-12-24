import { pristineNativeThreadPlaceholderSql } from '../computer/queued-thread-placeholder'

/** The first executor from a persisted human specification approval, not a
 * question wake, retry, another request, or a Run with native custody. Caller
 * supplies a server-owned alias and holds the Run lock before mutating it. */
export function approvedEmptyCloudQueueSql(r: 'r' | 'live') {
  return `${r}.kind='implement' AND ${r}.status='queued' AND ${r}."stopRequestedAt" IS NULL
    AND ${r}."explicitStopRequested" IS FALSE AND ${r}."startedAt" IS NULL
    AND ${r}."finishedAt" IS NULL AND ${r}."leaseExpiresAt" IS NULL
    AND ${r}."sessionId" IS NULL AND ${r}."deviceTokenId" IS NULL AND ${r}."worktreePath" IS NULL
    AND ${r}."retryOf" IS NULL AND ${r}."continuesRunId" IS NULL AND ${r}."questionContinuation" IS NULL
    AND EXISTS (
      SELECT 1 FROM factory_attempts a
      JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
      JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
        AND approval."sourceEventId"=t."sourceEventId" AND approval.result->'binding'->>'attemptId'=a.id::text
        AND approval.revision<t.revision AND approval.result->>'stage'='implement'
        AND approval.result->'binding'->>'taskId'=t.id::text AND approval.result->'binding'->>'issueId'=t."issueId"::text
      JOIN issues i ON i.id=t."issueId" AND i."workspaceId"=t."workspaceId" AND i."ownershipState"='bound'
      JOIN computer_run_bindings b ON b."runId"=a."runId" AND b."ownerId"=t."userId" AND b."workspaceId"=t."workspaceId"
      JOIN thread_machines m ON m."runId"=b."runId" AND m."ownerId"=b."ownerId"
        AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
      WHERE a."runId"=${r}.id AND t."userId"=${r}."userId" AND t."workspaceId"=${r}."workspaceId" AND t."issueId"=${r}."issueId"
        AND t.route->'flowVersion'='2'::jsonb AND t.stage='execute' AND t.status='running'
        AND a.stage='execute' AND a.status='running' AND a."sessionId" IS NULL AND a.output->>'requestEpoch'=t."sourceEventId"::text
        AND i.status NOT IN ('done','canceled','duplicate')
        AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL
        AND (${pristineNativeThreadPlaceholderSql})
    )`
}

export function hiddenApprovedEmptyCloudQueueSql(r: 'r' | 'live') {
  return `${r}."deletedAt" IS NOT NULL AND (${approvedEmptyCloudQueueSql(r)})`
}
