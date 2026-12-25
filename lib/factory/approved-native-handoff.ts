import 'server-only'
import { sql } from 'drizzle-orm'
import type { agentRuns } from '../db/schema'

export type NativePlannerApproval = { taskId: string; attemptId: string; requestEpoch: string; approvalEventId: string }
export type NativeHandoffRun = typeof agentRuns.$inferSelect & { thread_id: typeof agentRuns.$inferSelect['threadId'] }

export function isUnstartedApprovedExecution(run: NativeHandoffRun) {
  return run.kind === 'implement' && run.status === 'queued' && Boolean(run.thread_id) && !run.deletedAt && !run.stopRequestedAt &&
    !run.continuesRunId && !run.retryOf && !run.questionContinuation && !run.threadRelation && !run.startedAt &&
    !run.finishedAt && !run.sessionId && !run.deviceTokenId && !run.worktreePath && !run.leaseExpiresAt
}

/** The same recorded human approval, explicit successful Plan and active
 * execute attempt. Writers take the approval/task locks before Run custody. */
export function approvedNativeHandoffSql(actor: { userId: string; workspaceId: string }, issueId: string, sourceId: string, runId: string, lock = false) {
  return sql`SELECT t.id AS "taskId", a.id AS "attemptId", t."sourceEventId" AS "requestEpoch", approval."eventId" AS "approvalEventId"
    FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
    JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
      AND approval."sourceEventId"=t."sourceEventId" AND approval."sourceEventId"::text=a.output->>'requestEpoch'
      AND approval.result#>>'{binding,taskId}'=t.id::text AND approval.result#>>'{binding,attemptId}'=a.id::text
    JOIN factory_attempts spec ON spec.id=approval."attemptId" AND spec."taskId"=t.id AND spec.stage='spec' AND spec.status='passed'
    JOIN agent_runs plan ON plan.id=spec."runId" AND plan."userId"=t."userId" AND plan."workspaceId"=t."workspaceId" AND plan."issueId"=t."issueId"
    WHERE t."userId"=${actor.userId} AND t."workspaceId"=${actor.workspaceId} AND t."issueId"=${issueId}
      AND t.status='running' AND t.stage='execute' AND a.stage='execute' AND a.status='running' AND a."runId"=${runId}
      AND plan.id=${sourceId} AND plan.kind='plan' AND plan.status='succeeded' AND plan."stopReason"='submitted' AND plan."sessionId" IS NOT NULL
    LIMIT 2 ${lock ? sql`FOR SHARE OF t,a` : sql``}`
}

export function matchesNativePlannerApproval(rows: NativePlannerApproval[], expected: NativePlannerApproval) {
  const [current] = rows
  return rows.length === 1 && current.taskId === expected.taskId && current.attemptId === expected.attemptId &&
    current.requestEpoch === expected.requestEpoch && current.approvalEventId === expected.approvalEventId
}
