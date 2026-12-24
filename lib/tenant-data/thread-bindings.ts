import { and, eq, inArray, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { agentRuns, factoryAttempts } from '../db/schema'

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
