import { inArray, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, devices, factoryAttempts, factoryCandidates, factoryEvents, factoryTasks, issues, runCheckpoints, runChunks, runPublications } from '../db/schema'
import { deviceSessionOpenSql } from '../device-presence'
import { jsonbPath, jsonbText } from '../primitives/jsonb-predicates'
import { taskDeletedAt } from '../task-deletion'
import { currentTaskThreadRunSql } from '../task-thread-run'
import { waitingForLocalDeviceSql } from './thread-bindings'

export type FactoryProgress = {
  runId: string | null
  runStatus: string | null
  progressAt: Date
  activeRun: boolean
  uncertainEffect: boolean
  watchdog?: { reasonCode?: string; requestEpoch?: string; stoppedAt?: string }
}

/** Discovery only: the Task/Workspace lock still owns recovery authority.
 * Both the durable timer and the scheduled/explicit scanner use these aliases. */
export const FACTORY_WATCHDOG_ELIGIBLE_SQL = `
  t."issueId" IS NOT NULL
  AND (t.status IN ('pending','running') OR (t.status='blocked' AND a.output->'watchdog'->>'reasonCode'='task_stalled'))
  AND EXISTS (SELECT 1 FROM "user" u WHERE u.id=t."userId")
  AND t.stage IN ('spec','execute','review')
  AND (live.status IS NULL OR live.status NOT IN ('paused','waiting_input'))
  AND NOT ${waitingForLocalDeviceSql}
  AND live.report->>'awaitingCi' IS NULL`

// The age gate is strictly after 60 seconds; PostgreSQL timestamps resolve
// microseconds, and the timer rounds the final due instant up to milliseconds.
export const FACTORY_WATCHDOG_AGE_SQL = "interval '1 minute'"
export const FACTORY_WATCHDOG_RECEIPTS_SQL = `FROM factory_events e
  WHERE e."taskId"=t.id AND e.request->>'kind'='task_watchdog' AND e.request->>'attemptId'=t."attemptId"::text`
export const FACTORY_WATCHDOG_READY_AT_SQL = `greatest(t."updatedAt" + ${FACTORY_WATCHDOG_AGE_SQL} + interval '1 microsecond',
  (SELECT max((e.result->>'nextAt')::timestamptz) ${FACTORY_WATCHDOG_RECEIPTS_SQL}))`

const dialect = new PgDialect()
export type TaskRunScope = Pick<typeof agentRuns.$inferSelect, 'id' | 'userId' | 'workspaceId' | 'issueId'>

// Even a replaced attempt or one without a frozen envelope belongs to its answer.
export const notAnswerAttemptSql = sql`NOT EXISTS (
  SELECT 1 FROM ${factoryAttempts} a JOIN ${factoryTasks} t ON t.id=a."taskId"
  WHERE a."runId"=r.id AND t."userId"=r."userId" AND t."issueId"=r."issueId"
    AND t."workspaceId"=r."workspaceId" AND ${jsonbText(sql`t.route`, 'outcome')}='answer')`

/** After the claim commits the run may have been requeued, clearing startedAt. */
export async function readStartedTaskRun(tx: Pick<PoolClient, 'query'>, claim: TaskRunScope) {
  const query = dialect.sqlToQuery(sql`SELECT r."issueId", r."createdAt" FROM ${agentRuns} r
    WHERE r.id=${claim.id} AND r."userId"=${claim.userId} AND r."workspaceId"=${claim.workspaceId}
      AND r."issueId"=${claim.issueId} AND r."startedAt" IS NOT NULL
      AND ${jsonbText(jsonbPath(sql`r."agentDefinition"`, 'factoryExecution'), 'outcome')} IS DISTINCT FROM 'answer'
      AND ${notAnswerAttemptSql}`)
  return (await tx.query<{ issueId: string; createdAt: Date }>(query.sql, query.params)).rows[0]
}

/** Only the owner's primary attempt can finish the issue. Other members' work also blocks it. */
// An explicit reopening starts a new board action. Preserve the exact
// database timestamp so the owner's own reopening does not count as a
// subsequent manual status change. A normal reply cannot claim that action.
function reopenedAt(task: ReturnType<typeof sql>) {
  return sql`(SELECT e."createdAt" FROM ${factoryEvents} e WHERE e."taskId"=${task}.id
    AND e.request->>'kind'='request_epoch' AND e.result->>'reopened'='true'
    AND e.result->>'requestEpoch'=${task}."sourceEventId"::text)`
}

export async function readAnswerIssueStart(tx: PoolClient, task: { id: string; userId: string; workspaceId?: string | null; issueId: string }, runId: string) {
  const query = dialect.sqlToQuery(sql`WITH primary_runs AS (
    SELECT r.id, r."userId" FROM ${agentRuns} r WHERE r."issueId"=${task.issueId} AND r."workspaceId"=${task.workspaceId}
      AND ${sql.raw(currentTaskThreadRunSql)} AND r."threadRelation" IS DISTINCT FROM 'subagent'
  )
  SELECT (CASE WHEN t.route->>'sourceEventId'=t."sourceEventId"::text THEN t."createdAt"
    ELSE ${reopenedAt(sql`t`)} END)::text AS "createdAt" FROM ${factoryTasks} t WHERE t.id=${task.id} AND t."userId"=${task.userId}
    AND t."workspaceId"=${task.workspaceId} AND t."issueId"=${task.issueId}
    AND EXISTS (SELECT 1 FROM primary_runs WHERE id=${runId} AND "userId"=t."userId")
    AND NOT EXISTS (SELECT 1 FROM ${factoryTasks} sibling WHERE sibling."issueId"=t."issueId" AND sibling.id<>t.id)
    AND NOT EXISTS (SELECT id FROM primary_runs EXCEPT SELECT "runId" FROM ${factoryAttempts} WHERE "taskId"=t.id)`)
  return (await tx.query<{ createdAt: string | null }>(query.sql, query.params)).rows[0]?.createdAt
}

// Routing takes an issue share lock. Once it yields, a fresh statement must
// still see this acceptance as the latest work and no unfinished runs.
export async function readAcceptedIssueStart(tx: PoolClient, task: {
  id: string; issueId: string; userId: string; workspaceId?: string | null; candidateId: string | null
}) {
  const lock = dialect.sqlToQuery(sql`SELECT id FROM ${issues} WHERE id=${task.issueId}
    AND "workspaceId"=${task.workspaceId} AND "ownershipState"='bound' FOR UPDATE`)
  if (!(await tx.query(lock.sql, lock.params)).rowCount) return
  const query = dialect.sqlToQuery(sql`SELECT COALESCE(${reopenedAt(sql`a`)},a."createdAt")::text AS "createdAt" FROM ${factoryTasks} a
    WHERE a.id=${task.id} AND a."userId"=${task.userId} AND a."issueId"=${task.issueId}
      AND a."workspaceId"=${task.workspaceId} AND a."candidateId"=${task.candidateId}
      AND a.stage='approval' AND a.status='passed'
      AND NOT EXISTS (SELECT 1 FROM ${factoryTasks} newer WHERE newer."issueId"=a."issueId"
        AND (newer."createdAt",newer.id)>(a."createdAt",a.id))
      AND NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r."issueId"=a."issueId"
        AND ${inArray(sql`r.status`, UNFINISHED_RUN_STATUSES)})`)
  return (await tx.query<{ createdAt: string | null }>(query.sql, query.params)).rows[0]?.createdAt
}

export const factoryProgressAtSql = sql`GREATEST(t."updatedAt",a."createdAt",a."finishedAt",c."createdAt",cp."updatedAt",
  CASE WHEN r.status='queued' AND r."startedAt" IS NULL THEN
    (SELECT d."sessionOpenedAt" FROM ${devices} d WHERE d.id=r."deviceId" AND d."ownerId"=r."userId"
      AND d.kind='local' AND ${sql.raw(deviceSessionOpenSql('d'))}) END,
  (SELECT max(ch."createdAt") FROM ${runChunks} ch WHERE ch."runId"=r.id AND ch.chunk->>'type' IN ('tool-output-available','tool-output-error')))`

// Periodic discovery skips only known deletions. Authorization still runs under the Workspace lease.
export const factoryTaskNotDeletedSql = dialect.sqlToQuery(sql`NOT EXISTS (
  SELECT 1 FROM ${issues} WHERE ${issues.id}=t."issueId" AND ${issues.workspaceId}=t."workspaceId"
    AND ${taskDeletedAt(issues.content)} IS NOT NULL)`).sql

export async function readFactoryProgress(tx: PoolClient, task: { id: string; userId: string; issueId: string }) {
  const query = dialect.sqlToQuery(sql`
    SELECT a."runId",r.status AS "runStatus",a.output->'watchdog' AS watchdog,
    r."questionContinuation" IS NOT NULL AS "originalSessionOnly",
    ${factoryProgressAtSql} AS "progressAt",
    EXISTS(SELECT 1 FROM ${factoryAttempts} prior JOIN ${agentRuns} active ON active.id=prior."runId"
      WHERE prior."taskId"=t.id AND active."userId"=t."userId" AND active."issueId"=t."issueId"
        AND ${inArray(sql`active.status`, UNFINISHED_RUN_STATUSES)}) AS "activeRun",
    (EXISTS(SELECT 1 FROM operation_ledger o WHERE o."ownerId"=t."userId" AND o.status IN ('executing','uncertain')
        AND EXISTS(SELECT 1 FROM ${factoryAttempts} op WHERE op."taskId"=t.id
          AND (op."runId"=o."runId" OR op."runId"::text=o.binding->>'executionRunId')))
      OR EXISTS(SELECT 1 FROM ${runPublications} p JOIN ${factoryAttempts} op ON op."runId"=p."runId"
        WHERE op."taskId"=t.id AND p."userId"=t."userId" AND p.status='processing')) AS "uncertainEffect"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId"
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    LEFT JOIN ${factoryCandidates} c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN ${runCheckpoints} cp ON cp."runId"=r.id AND cp."userId"=t."userId" WHERE t.id=${task.id} AND t."userId"=${task.userId}
      AND t."issueId"=${task.issueId}`)
  const { rows } = await tx.query<FactoryProgress & { originalSessionOnly: boolean }>(query.sql, query.params)
  return rows[0]
}
