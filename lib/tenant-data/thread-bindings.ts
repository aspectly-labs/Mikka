import { and, eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { ORIGIN } from '../threads/history-sql'
import { foldChains, selectAttempts } from '../threads/attempt-projection'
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

/** A migrated transcript is the ordered executions bound to its Thread, not a
 * traversal of their ancestry. Only a real, adjacent unbound execution needs
 * the existing partial-backfill bridge (#4072). */
export async function readBoundTranscript(q: Query, owner: Owner, threadId: string) {
  const statement = dialect.sqlToQuery(sql`WITH members AS MATERIALIZED (
      SELECT x.id, x."createdAt", x."issueId", x."retryOf", x."continuesRunId", x."questionContinuation"
      FROM ${threads} t JOIN ${agentRuns} x ON x.thread_id=t.id
      WHERE t.id=${threadId} AND t.owner_id=${owner.ownerId} AND t.workspace_id=${owner.workspaceId}
        AND x."userId"=t.owner_id AND x."workspaceId"=t.workspace_id AND x."issueId" IS NOT DISTINCT FROM t.issue_id
    ), a AS (
      SELECT id AS root, false AS "depthExceeded" FROM members ORDER BY "createdAt",id LIMIT 1
    ), partial AS (
      SELECT EXISTS (SELECT 1 FROM members m JOIN ${agentRuns} u ON u.thread_id IS NULL
        AND u."userId"=${owner.ownerId} AND u."workspaceId"=${owner.workspaceId} AND u."issueId" IS NOT DISTINCT FROM m."issueId"
        AND (u.id IN (m."retryOf",m."continuesRunId",${sql.raw(ORIGIN('m'))})
          OR m.id IN (u."retryOf",u."continuesRunId",${sql.raw(ORIGIN('u'))}))) AS incomplete
    )
    SELECT ${sql.raw(selectAttempts(true))}, r."createdAt" AS "rootCreatedAt", r."codexPlanEnabled", partial.incomplete
    FROM members m JOIN ${agentRuns} x ON x.id=m.id
    CROSS JOIN a JOIN ${agentRuns} r ON r.id=a.root CROSS JOIN partial`)
  const { rows } = await q.query(statement.sql, statement.params)
  if (rows[0]?.incomplete === true) return 'partial' as const
  const [chain] = foldChains(rows)
  return chain ? { ...chain, threadId, ...(rows[0]?.codexPlanEnabled === true ? { codexPlanEnabled: true as const } : {}) } : null
}
