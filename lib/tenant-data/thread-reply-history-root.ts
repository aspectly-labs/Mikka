import 'server-only'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { ORIGIN, PARENT } from '../threads/history-sql'

const dialect = new PgDialect()

type AdmittedRun = { runId: string; ownerId: string; workspaceId: string; issueId: string | null }

/** A direct, fully persisted reply history uses the same immutable root as
 * its old chain, without ranking the whole Task. Mixed, disconnected or
 * otherwise unproved history still goes to the existing reader. */
export async function readBoundReplyHistoryRoot(database: Pick<Pool, 'query'>, admitted: AdmittedRun) {
  const { runId, ownerId, workspaceId, issueId } = admitted
  const query = dialect.sqlToQuery(sql`
    WITH RECURSIVE requested AS MATERIALIZED (
      SELECT r.id,r.thread_id FROM agent_runs r
      WHERE r.id=${runId} AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId}
        AND r."issueId" IS NOT DISTINCT FROM ${issueId}::uuid
    ), members AS MATERIALIZED (
      SELECT r.id,r."userId",r."workspaceId",r."issueId",r."retryOf",r."continuesRunId",${sql.raw(ORIGIN('r'))} AS origin
      FROM requested JOIN threads t ON t.id=requested.thread_id AND t.owner_id=${ownerId} AND t.workspace_id=${workspaceId}
        AND t.issue_id IS NOT DISTINCT FROM ${issueId}::uuid
      JOIN agent_runs r ON r.thread_id=t.id AND r."userId"=t.owner_id AND r."workspaceId"=t.workspace_id
    ), edges AS MATERIALIZED (
      SELECT child.id AS "childId", parent.id AS "parentId"
      FROM members child JOIN agent_runs parent ON ${sql.raw(PARENT('child', 'parent'))}
    ), one_root AS (
      SELECT min(member.id::text)::uuid AS id FROM members member
      WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e."childId"=member.id)
      HAVING count(*)=1
    ), descendants AS (
      SELECT id FROM one_root
      UNION
      SELECT e."childId" FROM descendants d JOIN edges e ON e."parentId"=d.id
    ), bound_root AS (
      SELECT root.id FROM one_root root
      WHERE NOT EXISTS (SELECT 1 FROM members WHERE "issueId" IS DISTINCT FROM ${issueId}::uuid)
        AND NOT EXISTS (SELECT 1 FROM edges e GROUP BY e."childId" HAVING count(*)>1)
        AND NOT EXISTS (SELECT 1 FROM edges e WHERE NOT EXISTS (SELECT 1 FROM members p WHERE p.id=e."parentId"))
        AND (SELECT count(*) FROM descendants)=(SELECT count(*) FROM members)
        -- Any direct edge to or from an old outside attempt makes this a
        -- mixed history. Inspect metadata in this Task only, not its graph.
        AND NOT EXISTS (
          SELECT 1 FROM agent_runs candidate
          WHERE candidate."workspaceId"=${workspaceId} AND candidate."userId"=${ownerId}
            AND ${issueId === null ? sql`candidate."issueId" IS NULL` : sql`candidate."issueId"=${issueId}`}
            AND candidate.thread_id IS DISTINCT FROM (SELECT thread_id FROM requested)
            AND EXISTS (SELECT 1 FROM members member WHERE ${sql.raw(PARENT('candidate','member',ORIGIN('candidate')))})
        )
        -- Every non-null pointer used by the existing projection must
        -- already be an exact member of the same settled history.
        AND NOT EXISTS (
          SELECT 1 FROM thread_reply_versions v
          LEFT JOIN members anchor ON anchor.id=v."anchorRunId"
          LEFT JOIN members admission ON admission.id=v."admissionRunId"
          LEFT JOIN members result ON result.id=v."resultRunId"
          WHERE v."rootRunId"=root.id AND v."userId"=${ownerId} AND v."workspaceId"=${workspaceId}
            AND (anchor.id IS NULL OR admission.id IS NULL OR (v."resultRunId" IS NOT NULL AND result.id IS NULL))
        )
    )
    SELECT (SELECT id FROM bound_root) AS "rootRunId" FROM requested`)
  const { rows: [row] } = await database.query<{ rootRunId: string | null }>(query.sql, query.params)
  return row
}
