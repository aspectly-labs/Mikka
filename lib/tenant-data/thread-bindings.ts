import { and, eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, threads } from '../db/schema'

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

/** Resolve a Task-changing request to an active execution of an owned Work
 * Thread. This selects identity, not the list of rows to be mutated. */
export async function threadTaskAnchor(q: Query, owner: Owner, reference: string) {
  const statement = dialect.sqlToQuery(sql`WITH linked AS (
      SELECT thread_id FROM ${agentRuns}
      WHERE ${agentRuns.id}=${reference} AND ${ownedRuns(owner)} AND "deletedAt" IS NULL
    )
    SELECT root.id, t.id AS "threadId" FROM ${threads} t
    JOIN LATERAL (
      SELECT r.id FROM ${agentRuns} r WHERE r.thread_id=t.id
        AND r."workspaceId"=t.workspace_id AND r."userId"=t.owner_id
        AND r."issueId" IS NOT DISTINCT FROM t.issue_id AND r."deletedAt" IS NULL
      ORDER BY r."createdAt",r.id LIMIT 1
    ) root ON true
    WHERE t.id=(SELECT thread_id FROM linked UNION ALL SELECT ${reference}::uuid WHERE NOT EXISTS (SELECT 1 FROM linked))
      AND t.workspace_id=${owner.workspaceId} AND t.owner_id=${owner.ownerId} AND t.kind='work'`)
  const { rows: [row] } = await q.query(statement.sql, statement.params)
  return row && typeof row.id === 'string' && typeof row.threadId === 'string' ? { id: row.id, threadId: row.threadId } : null
}
