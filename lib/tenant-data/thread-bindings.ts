import { and, eq, getTableName, inArray, sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient, QueryResultRow } from 'pg'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, factoryAttempts, factoryTasks, issues } from '../db/schema'
import { approvedEmptyCloudQueueSql, currentApprovedCloudQueueSql, hiddenRetiredSupersededQueueSql, originalApprovedCloudQueueSql } from '../factory/approved-empty-cloud-queue'

const dialect = new PgDialect()
type Owner = { ownerId: string; workspaceId: string }
type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

// Execution receipts and historical links are read on the caller's connection,
// including uncommitted bindings in a dispatch or billing transaction.
function ownedRuns(owner: Owner) {
  return and(eq(agentRuns.userId, owner.ownerId), eq(agentRuns.workspaceId, owner.workspaceId))
}

export async function executionBinding(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id FROM ${agentRuns}
    WHERE id=${runId} AND ${ownedRuns(owner)}`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

export async function billableExecution(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id, "agentDefinition"#>>'{projectExecution,projectId}' AS "projectId"
    FROM ${agentRuns} WHERE id=${runId} AND ${ownedRuns(owner)} AND "stopRequestedAt" IS NULL`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

export async function threadAnchor(q: Query, owner: Owner, reference: string) {
  const statement = dialect.sqlToQuery(sql`SELECT id FROM ${agentRuns}
    WHERE ${ownedRuns(owner)} AND (id=${reference} OR thread_id=${reference})
    ORDER BY (id=${reference}) DESC, id LIMIT 1`)
  return (await q.query(statement.sql, statement.params)).rows[0]?.id
}

/** All attempts must still belong to this owner and tenant. A partial backfill
 * can leave nulls, but a second binding or a split history is ambiguous. */
export async function uniqueThreadBinding(q: Query, owner: Owner, ids: string[], reference: string) {
  const statement = dialect.sqlToQuery(sql`WITH binding AS (
      SELECT min(thread_id::text)::uuid AS id FROM ${agentRuns}
      WHERE id=ANY(${sql.param(ids)}::uuid[]) AND ${ownedRuns(owner)}
      HAVING count(*)=${ids.length} AND count(DISTINCT thread_id)<=1
    )
    SELECT binding.id FROM binding WHERE NOT EXISTS (
      SELECT 1 FROM ${agentRuns} WHERE ${ownedRuns(owner)}
        AND (thread_id=binding.id OR thread_id=${reference} OR ${agentRuns.id}=${reference})
        AND ${agentRuns.id}<>ALL(${sql.param(ids)}::uuid[])
    )`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

/** The authorized Factory task is already locked on this client. Premark and
 * return its exact owned Runs together, retaining those locks for the caller. */
export function fenceSupersededFactoryRuns(tx: Pick<PoolClient, 'query'>,
  task: { id: string; userId: string; issueId: string }) {
  const statement = dialect.sqlToQuery(sql`UPDATE ${agentRuns}
    SET "stopRequestedAt"=COALESCE(${agentRuns.stopRequestedAt},now()),"updatedAt"=now()
    WHERE ${agentRuns.id} IN (SELECT ${factoryAttempts.runId} FROM ${factoryAttempts} WHERE ${eq(factoryAttempts.taskId, task.id)})
      AND ${and(eq(agentRuns.userId, task.userId), eq(agentRuns.issueId, task.issueId), inArray(agentRuns.status, UNFINISHED_RUN_STATUSES))}
    RETURNING ${agentRuns.id},${agentRuns.status},${agentRuns.workspaceId}`)
  return tx.query<Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'workspaceId'>>(statement.sql, statement.params)
}

async function scopedRows<T extends QueryResultRow>(q: Query, statement: SQL): Promise<T[]> {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return (await q.query(text, params)).rows as T[]
}

function threadOwner(owner: Owner) {
  return sql`r."userId"=${owner.ownerId} AND r."workspaceId"=${owner.workspaceId}`
}

export const interactiveStopAnchorFenceSql = ` AND "workspaceId" = $4::uuid AND (${hiddenRetiredSupersededQueueSql(getTableName(agentRuns))}) IS NOT TRUE FOR SHARE`

export async function ownedThreadRunVisibility(q: Query, owner: Owner, runId: string) {
  return (await scopedRows<{ issueId: string | null; deletedAt: Date | null }>(q, sql`SELECT r."issueId",r."deletedAt"
    FROM ${agentRuns} r WHERE r.id=${runId} AND ${threadOwner(owner)}`))[0]
}

/** Caller owns the thread admission guards and this transaction. Lock the
 * same Runs as provisioning; read current queue custody after any lock wait. */
export async function tombstoneOwnedThreadRuns(q: Query, owner: Owner, ids: string[], issueId: string | null) {
  const scope = sql`r.id=ANY(${sql.param(ids)}::uuid[]) AND ${threadOwner(owner)}
    AND r."issueId" IS NOT DISTINCT FROM ${issueId}::uuid`
  const locked = await scopedRows<{ id: string }>(q, sql`SELECT r.id FROM ${agentRuns} r WHERE ${scope} ORDER BY r.id FOR UPDATE OF r`)
  if (locked.length !== ids.length) return null
  const runs = await scopedRows<{ status: string; approvedEmpty: boolean }>(q, sql`SELECT r.status,
    (${sql.raw(approvedEmptyCloudQueueSql('r'))}) AS "approvedEmpty" FROM ${agentRuns} r WHERE ${scope}`)
  if (runs.some(run => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(run.status) && !run.approvedEmpty)) return 'working' as const
  return scopedRows<{ id: string; deletedAt: Date }>(q, sql`UPDATE ${agentRuns} r SET "deletedAt"=now(),"deletedBy"=${owner.ownerId},"updatedAt"=now()
    WHERE ${scope} AND r."deletedAt" IS NULL RETURNING r.id::text,r."deletedAt"`)
}

/** The browser action restores its chain during the root's window. Legacy REST
 * retains its per-run cutoff and does not touch activity timestamps. */
export function restoreOwnedThreadRuns(q: Query, owner: Owner, ids: string[], days: number, rootRunId?: string) {
  const deletedAt = rootRunId
    ? sql`(SELECT r."deletedAt" FROM ${agentRuns} r WHERE r.id=${rootRunId} AND ${threadOwner(owner)})`
    : sql`r."deletedAt"`
  return scopedRows<{ id: string }>(q, sql`UPDATE ${agentRuns} r SET "deletedAt"=NULL,"deletedBy"=NULL${rootRunId ? sql`,"updatedAt"=now()` : sql``}
    WHERE r.id=ANY(${sql.param(ids)}::uuid[]) AND ${threadOwner(owner)} AND r."deletedAt" IS NOT NULL
      AND ${deletedAt} > now()-make_interval(days => ${days}) RETURNING r.id::text`)
}

/** Deletion holds the same chain Runs in UUID order. Lock only the two
 * requested same-tenant, same-issue Runs before retention or reservation. */
export async function lockFactoryCloudRunPair(q: Pick<PoolClient, 'query'>, owner: Owner, previousRunId: string, runId: string, issueId: string) {
  return (await scopedRows(q, sql`SELECT r.id FROM ${agentRuns} r
    WHERE r.id IN (${previousRunId},${runId}) AND ${threadOwner(owner)} AND r."issueId"=${issueId}
      AND (r.id=${runId} OR r.status IN ('succeeded','failed','stopped','cancelled'))
    ORDER BY r.id FOR UPDATE OF r`)).length === 2
}

export async function lockFactoryCloudDestination(q: Query, owner: Owner, runId: string, issueId: string) {
  return (await scopedRows<typeof agentRuns.$inferSelect>(q, sql`SELECT r.* FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId"
    WHERE r.id=${runId} AND ${threadOwner(owner)} AND r."issueId"=${issueId} AND r.status='queued'
      AND r."stopRequestedAt" IS NULL FOR UPDATE OF r`))[0]
}

/** Cancel owns this Factory Task before touching the Run or its issue. The
 * original Workflow must take that same Task fence before issue -> Run. */
export async function lockApprovedQueueAuthority(q: Query, owner: Owner, runId: string) {
  const [task] = await scopedRows<{ issueId: string }>(q, sql`SELECT t."issueId" FROM ${agentRuns} r
    JOIN ${factoryAttempts} a ON a."runId"=r.id
    JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."attemptId"=a.id AND t."issueId"=r."issueId"
      AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId"
    WHERE r.id=${runId} AND ${threadOwner(owner)} AND (${sql.raw(originalApprovedCloudQueueSql('r'))}) FOR UPDATE OF t`)
  if (!task) return false
  const [issue] = await scopedRows(q, sql`SELECT i.id FROM ${issues} i
    WHERE i.id=${task.issueId} AND i."workspaceId"=${owner.workspaceId} AND i."ownershipState"='bound' FOR SHARE OF i`)
  return Boolean(issue)
}

/** The paired Machine lock proves its Workspace; keep stock historical Run
 * ownership under the same owner even when its old Workspace field is absent. */
export async function lockThreadRunForEnd(q: Query, ownerId: string, runId: string) {
  return (await scopedRows<Pick<typeof agentRuns.$inferSelect, 'status' | 'report' | 'deletedAt'>>(q,
    sql`SELECT status,report,"deletedAt" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${ownerId} FOR UPDATE`))[0]
}

export async function readApprovedEmptyThreadQueue(q: Query, owner: Owner, runId: string, scope?: Parameters<typeof approvedEmptyCloudQueueSql>[1]) {
  return (await scopedRows<{ deletedAt: Date | null }>(q, sql`SELECT r."deletedAt" FROM ${agentRuns} r
    WHERE r.id=${runId} AND ${threadOwner(owner)} AND ${sql.raw(approvedEmptyCloudQueueSql('r', scope))}`))[0]
}

export async function hasCurrentApprovedThreadQueue(q: Query, owner: Owner, runId: string) {
  return (await scopedRows(q, sql`SELECT 1 FROM ${agentRuns} r
    WHERE r.id=${runId} AND ${threadOwner(owner)} AND ${sql.raw(currentApprovedCloudQueueSql('r'))}`)).length > 0
}
