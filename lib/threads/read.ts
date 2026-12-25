import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { ORIGIN, PARENT, RUN_CHAIN_MAX_DEPTH, UUID } from './history-sql'

export interface ThreadQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

const dialect = new PgDialect()
const UUID_RE = new RegExp(UUID.slice(1, -1))

/**
 * Direct `thread_id`-first lookup for all runs belonging to the caller's thread.
 *
 * - Modern threads carry a persisted `thread_id` on `agent_runs` and resolve via
 *   one indexed query (`WHERE thread_id = $1`) with zero recursive CTE overhead,
 *   fenced to the anchor's owner, workspace, and `"issueId"` parity and ordered
 *   root-first so timestamp ties never flip `rootRunId` to a child continuation.
 * - Pre-migration rows whose `thread_id IS NULL` fall back to a bounded lineage
 *   query over `lib/threads/history-sql.ts`, preserving historical read parity
 *   while retiring callers off `lib/run-chain.ts`.
 */
export async function readThreadRunIds(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<{ rootRunId: string; runIds: string[]; threadId: string | null } | null> {
  if (!UUID_RE.test(runId)) return null
  const normalizedRunId = runId.toLowerCase()
  const anchorStmt = dialect.sqlToQuery(sql`
    SELECT id::text AS id, thread_id::text AS "threadId", "workspaceId"::text AS "workspaceId", "issueId"::text AS "issueId"
    FROM ${agentRuns}
    WHERE id=${normalizedRunId} AND "userId"=${userId}`)
  const { rows: [anchor] } = await q.query(anchorStmt.sql, anchorStmt.params)
  if (!anchor || typeof anchor.workspaceId !== 'string') return null
  const anchorIssueId = typeof anchor.issueId === 'string' ? anchor.issueId : null

  if (typeof anchor.threadId === 'string') {
    const directStmt = dialect.sqlToQuery(sql`
      SELECT id::text AS id
      FROM ${agentRuns}
      WHERE thread_id=${anchor.threadId}
        AND "userId"=${userId}
        AND "workspaceId"=${anchor.workspaceId}
        AND "issueId" IS NOT DISTINCT FROM ${anchorIssueId}::uuid
      ORDER BY ("retryOf" IS NULL AND "continuesRunId" IS NULL AND ("questionContinuation"->>'originRunId') IS NULL) DESC, "createdAt" ASC, id ASC`)
    const { rows } = await q.query(directStmt.sql, directStmt.params)
    const runIds = rows.map(row => String(row.id).toLowerCase())
    if (!runIds.includes(normalizedRunId)) return null
    return { rootRunId: runIds[0]!, runIds, threadId: anchor.threadId }
  }

  const fallbackStmt = dialect.sqlToQuery(sql`
    WITH RECURSIVE
      runs AS (
        SELECT r.id, r."userId", r."issueId", r."workspaceId", r."createdAt",
               ${sql.raw(ORIGIN('r'))} AS origin, r."retryOf", r."continuesRunId"
        FROM ${agentRuns} r
        WHERE r."userId" = ${userId}
          AND r."workspaceId" = ${anchor.workspaceId}
          AND r."issueId" IS NOT DISTINCT FROM (SELECT "issueId" FROM ${agentRuns} WHERE id=${normalizedRunId} AND "userId"=${userId})
      ),
      edges AS (
        SELECT DISTINCT c.id AS child, p.id AS parent FROM runs c JOIN runs p ON ${sql.raw(PARENT('c', 'p'))}
      ),
      up AS (
        SELECT id AS start, id AS node, 0 AS depth FROM runs
        UNION
        SELECT u.start, e.parent, u.depth + 1 FROM up u JOIN edges e ON e.child = u.node WHERE u.depth < ${RUN_CHAIN_MAX_DEPTH}
      ),
      assigned AS (
        SELECT DISTINCT ON (u.start) u.start AS id, u.node AS root,
          EXISTS (SELECT 1 FROM up tail JOIN edges e ON e.child=tail.node WHERE tail.start=u.start AND tail.depth=${RUN_CHAIN_MAX_DEPTH}) AS "depthExceeded"
        FROM up u JOIN runs n ON n.id = u.node
        ORDER BY u.start, u.depth DESC, n."createdAt", n.id
      ),
      selected AS (
        SELECT a.id, a.root, a."depthExceeded", r."createdAt"
        FROM assigned a JOIN runs r ON r.id = a.id
        WHERE a.root = (SELECT root FROM assigned WHERE id = ${normalizedRunId}::uuid)
      )
      SELECT id::text AS id, root::text AS root, "depthExceeded"
      FROM selected
      ORDER BY (id = root) DESC, "createdAt" ASC, id ASC`)
  const { rows } = await q.query(fallbackStmt.sql, fallbackStmt.params)
  if (!rows.length) return null
  if (rows.some(row => row.depthExceeded)) throw new Error('runChainDepthExceeded')
  const runIds = rows.map(row => String(row.id).toLowerCase())
  if (!runIds.includes(normalizedRunId)) return null
  return { rootRunId: String(rows[0]!.root).toLowerCase(), runIds, threadId: null }
}

/** Direct `thread_id`-first lookup for a thread's canonical root run ID. */
export async function readThreadRootRunId(
  q: ThreadQueryable,
  userId: string,
  runId: string,
): Promise<string | null> {
  const found = await readThreadRunIds(q, userId, runId)
  return found?.rootRunId ?? null
}
