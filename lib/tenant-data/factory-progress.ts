import { inArray, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, factoryAttempts, factoryCandidates, factoryEvents, factoryTasks, runCheckpoints, runChunks, runPublications } from '../db/schema'

export type FactoryProgress = {
  runId: string | null
  runStatus: string | null
  progressAt: Date
  activeRun: boolean
  uncertainEffect: boolean
  providerPending?: boolean
  watchdog?: { reasonCode?: string; requestEpoch?: string; stoppedAt?: string }
}

/** Discovery only: the Task/Workspace lock still owns recovery authority.
 * Both the durable timer and the scheduled/explicit scanner use these aliases. */
export const FACTORY_WATCHDOG_ELIGIBLE_SQL = `
  (t.status IN ('pending','running') OR (t.status='blocked' AND a.output->'watchdog'->>'reasonCode'='task_stalled'))
  AND EXISTS (SELECT 1 FROM "user" u WHERE u.id=t."userId")
  AND t.stage IN ('spec','execute','review','verify','monitor')
  AND (live.status IS NULL OR live.status NOT IN ('paused','waiting_input'))
  AND live.report->>'awaitingCi' IS NULL`

// The age gate is strictly after 60 seconds; PostgreSQL timestamps resolve
// microseconds, and the timer rounds the final due instant up to milliseconds.
export const FACTORY_WATCHDOG_AGE_SQL = "interval '1 minute'"
export const FACTORY_WATCHDOG_RECEIPTS_SQL = `FROM factory_events e
  WHERE e."taskId"=t.id AND e.request->>'kind'='task_watchdog' AND e.request->>'attemptId'=t."attemptId"::text`
export const FACTORY_WATCHDOG_READY_AT_SQL = `greatest(t."updatedAt" + ${FACTORY_WATCHDOG_AGE_SQL} + interval '1 microsecond',
  (SELECT max((e.result->>'nextAt')::timestamptz) ${FACTORY_WATCHDOG_RECEIPTS_SQL}))`

const dialect = new PgDialect()
export const factoryProgressAtSql = sql`GREATEST(t."updatedAt",a."createdAt",a."finishedAt",c."createdAt",cp."updatedAt",
  (SELECT max(ch."createdAt") FROM ${runChunks} ch WHERE ch."runId"=r.id AND ch.chunk->>'type' IN ('tool-output-available','tool-output-error')))`

export async function readFactoryProgress(tx: PoolClient, task: { id: string; userId: string; issueId: string }) {
  const query = dialect.sqlToQuery(sql`
    SELECT a."runId",r.status AS "runStatus",a.output->'watchdog' AS watchdog,
    (r."stopRequestedAt" IS NULL AND (
      (r.status='failed' AND r."stopReason"='provider_failure' AND r.report->'modelFallback'->>'state'='pending')
      OR (r.status='queued' AND previous.status='failed' AND previous."stopReason"='provider_failure' AND previous."stopRequestedAt" IS NULL
        AND previous.report->'modelFallback'->>'state'='switched' AND previous.report->'modelFallback'->>'retryRunId'=r.id::text
        AND previous.report->'modelFallback'->>'nextDefinitionDigest'=r."agentDefinition"->>'definitionDigest'))) AS "providerPending",
    r."questionContinuation" IS NOT NULL AS "originalSessionOnly",
    ${factoryProgressAtSql} AS "progressAt",
    EXISTS(SELECT 1 FROM ${factoryAttempts} prior JOIN ${agentRuns} active ON active.id=prior."runId"
      WHERE prior."taskId"=t.id AND active."userId"=t."userId" AND active."issueId"=t."issueId"
        AND ${inArray(sql`active.status`, UNFINISHED_RUN_STATUSES)}) AS "activeRun",
    (EXISTS(SELECT 1 FROM factory_publications p WHERE p."taskId"=t.id AND p.status IN ('reserved','uncertain'))
      OR EXISTS(SELECT 1 FROM operation_ledger o WHERE o."ownerId"=t."userId" AND o.status IN ('executing','uncertain')
        AND EXISTS(SELECT 1 FROM ${factoryAttempts} op WHERE op."taskId"=t.id
          AND (op."runId"=o."runId" OR op."runId"::text=o.binding->>'executionRunId')))
      OR EXISTS(SELECT 1 FROM ${runPublications} p JOIN ${factoryAttempts} op ON op."runId"=p."runId"
        WHERE op."taskId"=t.id AND p."userId"=t."userId" AND p.status='processing')) AS "uncertainEffect"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId"
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    LEFT JOIN LATERAL (SELECT source.id FROM ${factoryEvents} e JOIN ${agentRuns} source ON source.id::text=e.request->>'priorRunId'
      WHERE e."taskId"=t.id AND e.result->>'runId'=r.id::text AND t.stage IN ('review','verify','monitor')
        AND source.report->'modelFallback'->>'retryRunId'=r.id::text LIMIT 1) provider_check ON r."retryOf" IS NULL
    LEFT JOIN ${agentRuns} previous ON previous.id=COALESCE(r."retryOf",provider_check.id) AND previous."userId"=t."userId" AND previous."issueId"=t."issueId"
    LEFT JOIN ${factoryCandidates} c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN ${runCheckpoints} cp ON cp."runId"=r.id AND cp."userId"=t."userId" WHERE t.id=${task.id} AND t."userId"=${task.userId}
      AND t."issueId"=${task.issueId}`)
  const { rows } = await tx.query<FactoryProgress & { originalSessionOnly: boolean }>(query.sql, query.params)
  return rows[0]
}
