import 'server-only'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../db/schema'
import { pristineNativeThreadPlaceholderSql, reconcileUntilSql } from '../computer/queued-thread-placeholder'

export const factoryProgressAtSql = `GREATEST(t."updatedAt",a."createdAt",a."finishedAt",c."createdAt",cp."updatedAt",
  (SELECT max(ch."createdAt") FROM run_chunks ch WHERE ch."runId"=r.id AND ch.chunk->>'type' IN ('tool-output-available','tool-output-error')))`

export function factoryProgressDeadline(stage: string, progressAt: Date) {
  return progressAt.getTime() + (stage === 'execute' ? 45 : 20) * 60_000
}

export type PausedPlanner = { sandboxId: string }

/** The human approval binds one plan and one execution attempt. Serialize with
 * the watchdog and owner replacement before locking the queue or predecessor. */
export async function lockApprovedHandoff(tx: PoolClient, actor: { userId: string; workspaceId: string }, runId: string) {
  const db = drizzle(tx)
  const { rows: [approval] } = await db.execute<{ previousRunId: string; progressAt: string; current: boolean }>(sql`
    SELECT spec."runId" AS "previousRunId", ${sql.raw(factoryProgressAtSql)} AS "progressAt",
      (t.status='running' AND t."attemptId"=a.id AND t."sourceEventId"=approval."sourceEventId" AND a.status='running') AS current
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    JOIN factory_spec_approvals approval ON approval."taskId"=t.id AND approval."userId"=t."userId"
      AND approval.result#>>'{binding,attemptId}'=a.id::text
    JOIN factory_attempts spec ON spec.id=approval."attemptId" AND spec."taskId"=t.id AND spec.stage='spec' AND spec.status='passed'
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId" AND r."issueId"=t."issueId"
    LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN run_checkpoints cp ON cp."runId"=r.id AND cp."userId"=t."userId"
    WHERE r.id=${runId} AND t."userId"=${actor.userId} AND t."workspaceId"=${actor.workspaceId} AND a.stage='execute'
      AND r.kind='implement' AND r.status='queued' AND r."retryOf" IS NULL AND r."continuesRunId" IS NULL
      AND r."questionContinuation" IS NULL AND r."agentDefinition"->'taskMachine' IS NULL
    FOR UPDATE OF t`)
  if (!approval) return
  const { rows: [queue] } = await db.execute<{ pristine: boolean; restoring: boolean; observer: number; checked: string }>(sql`
    SELECT (${sql.raw(pristineNativeThreadPlaceholderSql)}) AS pristine, ${sql.raw(reconcileUntilSql)} AS observer,
      (m.lifecycle->'portableWorkspaceRestorePending'='true'::jsonb AND m."sandboxId" IS NOT NULL
        AND m."issueId"=r."issueId" AND m.state<>'ended') AS restoring,
      clock_timestamp() AS checked
    FROM ${agentRuns} r JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=r."workspaceId" AND m."botId"=b."botId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND r.status='queued' AND r."stopRequestedAt" IS NULL
      AND r."deletedAt" IS NULL AND r."startedAt" IS NULL AND r."sessionId" IS NULL AND r."deviceTokenId" IS NULL
      AND r."worktreePath" IS NULL AND r."leaseExpiresAt" IS NULL FOR UPDATE OF r,m`)
  if (!queue?.pristine && !queue?.restoring) return
  const deadline = factoryProgressDeadline('execute', new Date(approval.progressAt))
  const checked = Date.parse(queue.checked)
  return {
    previousRunId: approval.previousRunId, deadline, restoring: queue.restoring,
    closed: !approval.current || checked >= deadline,
    retryAt: queue.pristine && queue.observer > checked ? Math.min(queue.observer, deadline) : undefined,
  }
}
